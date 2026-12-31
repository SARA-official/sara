import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { MailInquiryCandidate } from './MailInquiryCandidates'
const fake=vi.hoisted(()=>({byEmail:vi.fn(),companyList:vi.fn(),companyDetail:vi.fn(),create:vi.fn(),
  setting:vi.fn(),current:vi.fn(),admit:vi.fn(),companyCreate:vi.fn(),link:vi.fn(),tenant:vi.fn()}))
vi.mock('../retrieval/ContactReadGatewayService',async()=>{
  const actual=await vi.importActual<typeof import('../retrieval/ContactReadGatewayService')>('../retrieval/ContactReadGatewayService')
  return {...actual,ContactReadGatewayService:class {byEmail=fake.byEmail}}
})
vi.mock('../retrieval/CompanyReadGatewayService',()=>({CompanyReadGatewayService:class {list=fake.companyList;detail=fake.companyDetail}}))
vi.mock('../contacts/auto-create/AutoContactCreator',()=>({autoContactCreator:{create:fake.create}}))
vi.mock('../companies/auto-create/AutoCompanyCreator',()=>({createAutomaticCompany:fake.companyCreate}))
vi.mock('../contacts/relations/ContactRelationWriteService',()=>({getContactRelationWriteService:()=>({ensureCompanyForPrincipal:fake.link})}))
vi.mock('../TenantAccessService',()=>({TenantAccessService:class {resolveTenantContext=fake.tenant}}))
vi.mock('../TenantSettingsService',async(importOriginal)=>({
  ...await importOriginal<typeof import('../TenantSettingsService')>(),
  TenantSettingsService:class {getSetting=fake.setting},
}))
vi.mock('../semantic-memory/admission/SemanticSourceAdmissionService',()=>({createSemanticSourceAdmissionService:()=>({read:fake.admit})}))
vi.mock('./MailInquiryCandidates',()=>({readMailInquiryCandidate:fake.current}))
import { resolveMailInquiryIdentity, structuredInquiryTitles } from './MailInquiryIdentity'
import { checkAutoContactExternalSource, structuredMailCandidateCompanyWebsite } from '../contacts/auto-create/AutoContactSourcePolicy'

const scope={tenantId:'tenant',userId:'owner'}
const mail:MailInquiryCandidate={emailMessageId:'mail',sourceRef:'email_message:mail',sourceHash:'mail-hash',
  sourceAccountId:'account',threadId:'thread',receivedAt:'2026-11-10T12:00:00Z',sender:'person@example.test',
  senderName:'Do not split this display name',subject:'Inquiry',inquiryConfidence:0.9,
  classificationReason:'Existing verdict',classificationUpdatedAt:'2026-11-10T12:01:00Z',classificationModel:'jev'}
const external={id:'external',allowed:true,given_name:'Ludolf',family_name:'Schallmoser',org_name:null,
  google_names:[{givenName:'Ludolf',familyName:'Schallmoser',honorificPrefix:'DI Dr.',honorificSuffix:'MBA'}],version:'provider-v1'}
function database(options:{external?:unknown[];companies?:unknown[];refs?:unknown[];guardIdentity?:unknown;sourceHash?:string;
  storedCandidate?:unknown;guardCandidate?:unknown}={}) {
  const statements:CompiledQuery[]=[]
  const driver=new DummyDriver()
  driver.acquireConnection=async()=>({executeQuery:async(query:CompiledQuery)=>{
    statements.push(query)
    return {rows:query.sql.includes('lead_intake_external_identity_v1')?options.external??[]
      :query.sql.includes('lead_intake_current_company_v1')?options.companies??[]
      :query.sql.includes('automatic_mail_identity_source_v1')?options.guardIdentity?[options.guardIdentity]:[]
      :query.sql.includes('lead_intake_stored_mail_candidate_v1')?options.storedCandidate?[options.storedCandidate]:[]
      :query.sql.includes('automatic_stored_mail_candidate_v1')?options.guardCandidate?[options.guardCandidate]:[]
      :query.sql.includes('email_index_sources_v1')?[{id:'mail',source_hash:options.sourceHash??mail.sourceHash,sender:mail.sender,sender_kind:'known_contact'}]
      :query.sql.includes('SELECT message.id FROM public.email_message')?[{id:'mail'}]
      :query.sql.includes('FROM public.object_ref')?options.refs??[]:[]}
  }}) as never
  const db=new Kysely<any>({dialect:{createAdapter:()=>new PostgresAdapter(),createDriver:()=>driver,
    createIntrospector:db=>new PostgresIntrospector(db),createQueryCompiler:()=>new PostgresQueryCompiler()}})
  return {db,statements}
}
beforeEach(()=>{
  vi.clearAllMocks()
  fake.byEmail.mockResolvedValue({contacts:[],resolution:{outcome:'unambiguous',matched_person_count:0},
    coverage:{negative_claims_allowed:true,has_more:false}})
  fake.companyList.mockResolvedValue({companies:[],coverage:{negative_claims_allowed:true,has_more:false},continuation:{token:null}})
  fake.companyDetail.mockResolvedValue({status:'not_found',companies:[]})
  fake.setting.mockResolvedValue(undefined)
  fake.current.mockResolvedValue(mail)
  fake.admit.mockResolvedValue({admitted:true})
  fake.create.mockResolvedValue({status:'created',contactId:'created-contact',isActive:false})
  fake.companyCreate.mockResolvedValue({status:'created',companyId:'created-company',isActive:false})
  fake.link.mockResolvedValue({id:'link',is_primary:true,is_current:true})
  fake.tenant.mockResolvedValue({tenantId:scope.tenantId,tenantRole:'admin'})
})

describe('mail inquiry identity uses recorded fields only',()=>{
  it('reuses an exact existing contact, including inactive contacts, and its current admitted primary company',async()=>{
    fake.byEmail.mockResolvedValue({contacts:[{ref:'person:existing',display_name:'Recorded person'}],
      resolution:{outcome:'unambiguous',matched_person_count:1},coverage:{negative_claims_allowed:true,has_more:false}})
    fake.companyDetail.mockResolvedValue({status:'success',companies:[{name:'Recorded company'}]})
    const {db}=database({companies:[{company_id:'company'}]})
    expect(await resolveMailInquiryIdentity(db,scope,mail,{create:true,agentId:'agent'}))
      .toMatchObject({contactId:'existing',displayName:'Recorded person',companyId:'company',companyName:'Recorded company'})
    expect(fake.byEmail).toHaveBeenCalledWith({...scope,email:mail.sender,count:100})
    expect(fake.create).not.toHaveBeenCalled()
  })

  it('never invents a person from a mail display name or the address local-part',async()=>{
    const {db}=database()
    expect(await resolveMailInquiryIdentity(db,scope,mail,{create:true,agentId:'agent'}))
      .toMatchObject({contactId:null,displayName:null,reason:'contact_identity_unavailable'})
    expect(fake.create).not.toHaveBeenCalled()
  })

  it('DRY-RUN reports structured identity without creating, then the real path creates one inactive contact',async()=>{
    const {db,statements}=database({external:[external]})
    expect(await resolveMailInquiryIdentity(db,scope,mail,{create:false,agentId:'agent'}))
      .toMatchObject({contactId:null,displayName:'Ludolf Schallmoser',wouldCreateContact:true})
    expect(fake.create).not.toHaveBeenCalled()
    expect(await resolveMailInquiryIdentity(db,scope,mail,{create:true,agentId:'agent',runId:'run'}))
      .toMatchObject({contactId:'created-contact'})
    expect(fake.create).toHaveBeenCalledWith(expect.objectContaining({firstName:'Ludolf',lastName:'Schallmoser',
      titleBefore:'DI Dr.',titleAfter:'MBA',email:mail.sender,active:false,
      source:expect.objectContaining({kind:'mail_candidate',id:mail.emailMessageId,emailMessageId:mail.emailMessageId,
        sourceRef:'external_contact:external',sourceVersion:'provider-v1',runId:'run'})}))
    expect(fake.create.mock.calls[0][0]).not.toHaveProperty('notes')
    const query=statements.find(statement=>statement.sql.includes('lead_intake_external_identity_v1'))!
    for(const guard of ['account.user_id=e.user_id','account.provider=e.source_provider','no_ai_usage','restricted','audit_only'])
      expect(query.sql).toContain(guard)
  })

  it('defers ambiguous or withheld identity, changed mail, and an OFF contact creation setting',async()=>{
    const hidden=database({external:[{...external,allowed:false,given_name:null,family_name:null}]})
    expect(await resolveMailInquiryIdentity(hidden.db,scope,mail,{create:true,agentId:'agent'}))
      .toMatchObject({reason:'external_identity_policy_withheld'})
    const ambiguous=database({external:[external,{...external,id:'other',given_name:'Another'}]})
    expect(await resolveMailInquiryIdentity(ambiguous.db,scope,mail,{create:true,agentId:'agent'}))
      .toMatchObject({reason:'external_identity_ambiguous'})
    const {db}=database({external:[external]})
    fake.current.mockResolvedValue({...mail,sourceHash:'changed'})
    expect(await resolveMailInquiryIdentity(db,scope,mail,{create:true,agentId:'agent'}))
      .toMatchObject({reason:'mail_source_changed_or_unavailable'})
    fake.setting.mockResolvedValue(false)
    expect(await resolveMailInquiryIdentity(db,scope,mail,{create:false,agentId:'agent'}))
      .toMatchObject({wouldCreateContact:false,reason:'contact_auto_creation_disabled'})
    expect(fake.create).not.toHaveBeenCalled()
  })

  it('defers the whole creation when a sourced organization has no explicit business website',async()=>{
    const {db}=database({external:[{...external,org_name:'Actual supplied organization'}]})
    expect(await resolveMailInquiryIdentity(db,scope,mail,{create:false,agentId:'agent'}))
      .toMatchObject({companyName:'Actual supplied organization',contactId:null,companyId:null,reason:'company_website_unavailable'})
    expect(fake.companyList).toHaveBeenCalledWith(expect.objectContaining({name:'Actual supplied organization'}))
    expect(fake.create).not.toHaveBeenCalled()
    expect(fake.companyCreate).not.toHaveBeenCalled()
  })

  it('creates a sourced company through its normal creator then links the inactive contact through the relation writer',async()=>{
    const person={...external,id:'11111111-1111-4111-8111-111111111111',org_name:'Actual organization',
      google_urls:[{type:'work',value:'https://business.example.test'}]}
    const {db}=database({external:[person],guardIdentity:person})
    expect(await resolveMailInquiryIdentity(db,scope,mail,{create:false,agentId:null}))
      .toMatchObject({wouldCreateContact:true,wouldCreateCompany:true})
    expect(fake.companyCreate).not.toHaveBeenCalled()
    expect(await resolveMailInquiryIdentity(db,scope,mail,{create:true,agentId:'agent'}))
      .toMatchObject({contactId:'created-contact',companyId:'created-company',companyName:'Actual organization'})
    expect(fake.companyCreate).toHaveBeenCalledWith(expect.objectContaining({name:'Actual organization',
      website:structuredMailCandidateCompanyWebsite(person),source:expect.objectContaining({kind:'mail_candidate',
        mailSourceHash:mail.sourceHash,sourceRef:`external_contact:${person.id}`})}))
    expect(fake.link).toHaveBeenCalledWith(expect.objectContaining({principalId:scope.userId,tenantRole:'admin'}),
      'created-contact',{company_id:'created-company',is_primary:true},{preserveOtherPrimary:true})
  })

  it('binds the governed source guard to current mail, provider version and the exact proposed fields',async()=>{
    const person={...external,org_name:'Actual organization',google_urls:[{type:'work',value:'https://business.example.test'}]}
    const {db,statements}=database({guardIdentity:person})
    const source={kind:'mail_candidate' as const,id:mail.emailMessageId,emailMessageId:mail.emailMessageId,
      mailSourceHash:mail.sourceHash,sourceRef:'external_contact:11111111-1111-4111-8111-111111111111',sourceVersion:person.version}
    expect(await checkAutoContactExternalSource(db,{...scope,source,person:{firstName:'Ludolf',lastName:'Schallmoser',
      email:mail.sender,titleBefore:'DI Dr.',titleAfter:'MBA'}})).toEqual({allowed:true})
    expect(await checkAutoContactExternalSource(db,{...scope,source,person:{firstName:'Invented',lastName:'Schallmoser'}}))
      .toMatchObject({allowed:false,reason:'external_person_fields_not_grounded'})
    expect(await checkAutoContactExternalSource(db,{...scope,source,company:{name:'Actual organization',website:'https://wrong.example.test'}}))
      .toMatchObject({allowed:false,reason:'external_company_fields_not_grounded'})
    expect(await checkAutoContactExternalSource(database({sourceHash:'changed'}).db,{...scope,source,company:{name:'Actual organization'}}))
      .toMatchObject({allowed:false,reason:'mail_source_changed_or_denied'})
    const guard=statements.find(statement=>statement.sql.includes('automatic_mail_identity_source_v1'))!
    for(const item of ['FOR SHARE OF e,account','account.provider=e.source_provider','source_etag','no_ai_usage'])expect(guard.sql).toContain(item)
    expect(guard.parameters).toContain(person.version)
    expect(structuredMailCandidateCompanyWebsite({...person,google_urls:[{type:'home',value:'https://personal.example.test'}]})).toBeNull()
  })

  it('copies only structured honorifics for the same exact provider person',()=>{
    expect(structuredInquiryTitles(external)).toEqual({titleBefore:'DI Dr.',titleAfter:'MBA'})
    expect(structuredInquiryTitles({...external,google_names:[{givenName:'Another',familyName:'Person',honorificPrefix:'Dr.'}]}))
      .toEqual({})
    expect(structuredInquiryTitles({...external,google_names:null})).toEqual({})
  })

  it('reuses a frozen admitted 1.78 mail candidate without reparsing or using its domain as a company',async()=>{
    const candidate={id:'22222222-2222-4222-8222-222222222222',first_name:'Existing',last_name:'Candidate',
      title_before:'Dr.',title_after:null,version:'candidate-v1',status:'pending',allowed:true,
      evidence_mail_id:'33333333-3333-4333-8333-333333333333',
      parse:{source:'display_name',requires_review:false,first_name:'Existing',last_name:'Candidate',title_before:'Dr.',title_after:null}}
    const {db,statements}=database({storedCandidate:candidate})
    expect(await resolveMailInquiryIdentity(db,scope,mail,{create:false,agentId:null}))
      .toMatchObject({displayName:'Existing Candidate',companyName:null,wouldCreateContact:true})
    expect(fake.create).not.toHaveBeenCalled()
    expect(await resolveMailInquiryIdentity(db,scope,mail,{create:true,agentId:'agent'}))
      .toMatchObject({contactId:'created-contact',companyName:null})
    expect(fake.create).toHaveBeenCalledWith(expect.objectContaining({firstName:'Existing',lastName:'Candidate',
      titleBefore:'Dr.',source:expect.objectContaining({kind:'mail_candidate',id:candidate.id,
        sourceRef:`contact_email_import_candidate:${candidate.id}`,sourceVersion:'candidate-v1',
        emailMessageId:candidate.evidence_mail_id,mailSourceHash:mail.sourceHash})}))
    const query=statements.find(statement=>statement.sql.includes('lead_intake_stored_mail_candidate_v1'))!
    expect(query.sql).not.toContain('company_name')
    expect(query.sql).not.toContain('c.domain')
    expect(await resolveMailInquiryIdentity(database({storedCandidate:{...candidate,
      parse:{...candidate.parse,source:'email_localpart'}}}).db,scope,mail,{create:true,agentId:'agent'}))
      .toMatchObject({reason:'stored_mail_candidate_not_admitted'})
  })

  it('the governed stored-candidate guard refuses changed fields and keeps exact candidate/version/owner binding',async()=>{
    const candidate={first_name:'Existing',last_name:'Candidate',title_before:'Dr.',title_after:null,email_norm:mail.sender}
    const {db,statements}=database({guardCandidate:candidate})
    const source={kind:'mail_candidate' as const,id:'22222222-2222-4222-8222-222222222222',
      sourceRef:'contact_email_import_candidate:22222222-2222-4222-8222-222222222222',
      sourceVersion:'candidate-v1',emailMessageId:'33333333-3333-4333-8333-333333333333',mailSourceHash:mail.sourceHash}
    const person={firstName:'Existing',lastName:'Candidate',titleBefore:'Dr.',email:mail.sender}
    expect(await checkAutoContactExternalSource(db,{...scope,source,person})).toEqual({allowed:true})
    expect(await checkAutoContactExternalSource(db,{...scope,source,person:{...person,firstName:'Invented'}}))
      .toMatchObject({allowed:false,reason:'stored_mail_candidate_fields_not_grounded'})
    const query=statements.find(statement=>statement.sql.includes('automatic_stored_mail_candidate_v1'))!
    for(const guard of ["'display_name','manual'","'requires_review'='false'::jsonb",'FOR SHARE OF c','c.user_id=','c.updated_at::text='])
      expect(query.sql).toContain(guard)
  })
})
