import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler,
  type CompiledQuery } from 'kysely'
import { describe, expect, it } from 'vitest'
import { indexedMailInquiryQuery, listMailInquiryCandidates, readMailInquiryCandidate,
  selectMailInquiryCandidates, type IndexedMailInquiry } from './MailInquiryCandidates'
import type { EmailIndexSource } from '../email-index/EmailIndexSource'

const asOf = new Date('2026-11-10T12:00:00.000Z')
const scope = {tenantId:'00000000-0000-4000-8000-000000000001',userId:'00000000-0000-4000-8000-000000000002'}
const row = (id = 'mail-1', changes: Partial<IndexedMailInquiry> = {}): IndexedMailInquiry => ({
  id,message_id:id,source_hash:`hash-${id}`,admission:'relevant',source_account_id:'account',thread_id:`thread-${id}`,
  received_at:new Date('2026-11-09T12:00:00Z'),direction:'inbound',replied:false,spam_or_quarantine:false,
  classification_class:'signal',inquiry_confidence:0.5,classification_reason:'Stored index reason',classification_updated_at:asOf,
  classification_model:'jev-native',...changes,
})
const source = (mail: IndexedMailInquiry, changes: Partial<EmailIndexSource> = {}): EmailIndexSource => ({
  id:mail.id,source_hash:mail.source_hash ?? '',sender_kind:'known_contact',sender:'person@example.test',
  sender_name:'Existing sender',subject:'Existing request',body_head:'PRIVATE body never returned',
  message_at:'2026-11-09T12:00:00Z',owner_address:'owner@example.test',recipient_count:1,
  has_attachments:false,has_list_id:false,is_auto_generated:false,...changes,
})

describe('mail inquiry candidate selection', () => {
  it('includes the exact 90-day and 0.5 confidence boundaries for signal inquiries', () => {
    const mail = row('boundary',{received_at:new Date(asOf.getTime()-90*24*60*60*1000)})
    const result = selectMailInquiryCandidates([mail],new Map([[mail.id,source(mail)]]),asOf)
    expect(result.examined).toBe(1)
    expect(result.excluded).toEqual([])
    expect(result.candidates[0]).toMatchObject({emailMessageId:mail.id,inquiryConfidence:0.5,
      classificationUpdatedAt:asOf.toISOString(),classificationModel:'jev-native'})
    expect(JSON.stringify(result)).not.toContain('PRIVATE body')
    expect(result.candidates[0]).not.toHaveProperty('body_head')
  })

  it('accounts for noise, missing class and lower or missing confidence as explicit exclusions', () => {
    const rows = [row('noise',{classification_class:'noise',inquiry_confidence:1}),
      row('missing-class',{classification_class:null}),row('low',{inquiry_confidence:0.499999}),
      row('missing-confidence',{inquiry_confidence:null}),row('signal',{inquiry_confidence:1})]
    const result = selectMailInquiryCandidates(rows,new Map(rows.map(mail=>[mail.id,source(mail)])),asOf)
    expect(result.candidates.map(candidate=>candidate.emailMessageId)).toEqual(['signal'])
    expect(result.excluded).toEqual([
      {emailMessageId:'noise',reason:'noise_class'},
      {emailMessageId:'missing-class',reason:'noise_class'},
      {emailMessageId:'low',reason:'below_confidence'},
      {emailMessageId:'missing-confidence',reason:'below_confidence'},
    ])
    expect(result.examined).toBe(result.candidates.length+result.excluded.length)
  })

  it('counts messages without a completed verdict and does not select them', () => {
    const mail = row('pending', { admission:null, source_hash:null, classification_updated_at:null })
    const result = selectMailInquiryCandidates([mail], new Map(), asOf)
    expect(result.candidates).toEqual([])
    expect(result.excluded).toEqual([{ emailMessageId:'pending', reason:'no_verdict' }])
    expect(result.examined).toBe(1)
  })

  it('preserves PostgreSQL microseconds for the exact classification version fence', () => {
    const version='2026-11-10 12:01:02.123456+00'
    const mail=row('microseconds',{classification_updated_at:version})
    const result=selectMailInquiryCandidates([mail],new Map([[mail.id,source(mail)]]),asOf)
    expect(result.candidates[0]?.classificationUpdatedAt).toBe(version)
    const dialect={createAdapter:()=>new PostgresAdapter(),createDriver:()=>new DummyDriver(),
      createIntrospector:(db:Kysely<any>)=>new PostgresIntrospector(db),createQueryCompiler:()=>new PostgresQueryCompiler()}
    const db=new Kysely<any>({dialect})
    expect(indexedMailInquiryQuery(scope,asOf).compile(db).sql).toContain('c.updated_at::text AS classification_updated_at')
  })

  it('accounts for every declined inquiry without exposing its source subject or body', () => {
    const rows = [row('old',{received_at:new Date(asOf.getTime()-90*24*60*60*1000-1)}),
      row('future',{received_at:new Date(asOf.getTime()+1)}),row('sent',{direction:'outbound'}),
      row('no-thread',{thread_id:null}),row('replied',{replied:true}),
      row('spam',{spam_or_quarantine:true}),row('private'),row('changed'),row('own'),
      row('no-time',{received_at:null}),row('missing',{message_id:null})]
    const sources = new Map(rows.filter(mail=>mail.id!=='private').map(mail=>[mail.id,source(mail,
      mail.id==='changed'?{source_hash:'new-hash'}:mail.id==='own'?{sender_kind:'own_address'}:{})]))
    const result = selectMailInquiryCandidates(rows,sources,asOf)
    expect(result.candidates).toEqual([])
    expect(result.excluded.map(item=>[item.emailMessageId,item.reason])).toEqual([
      ['old','older_than_90_days'],['future','future_received_at'],['sent','not_inbound'],
      ['no-thread','thread_unavailable'],['replied','already_replied'],['spam','spam_or_quarantine'],
      ['private','source_unavailable_or_policy'],['changed','source_changed'],['own','own_sender'],
      ['no-time','missing_received_at'],['missing','message_unavailable'],
    ])
    expect(result.examined).toBe(result.excluded.length)
    expect(JSON.stringify(result)).not.toContain('Existing request')
  })

  it('keeps two different mail sources distinct even when sender and thread are the same', () => {
    const rows = [row('request-1',{thread_id:'one-thread'}),row('request-2',{thread_id:'one-thread'})]
    const result = selectMailInquiryCandidates(rows,new Map(rows.map(mail=>[mail.id,source(mail)])),asOf)
    expect(result.candidates.map(candidate=>candidate.sourceRef)).toEqual([
      'email_message:request-1','email_message:request-2',
    ])
    expect(new Set(result.candidates.map(candidate=>candidate.sourceHash)).size).toBe(2)
  })

  it('narrows an effect-bound recheck to one index id before running the authoritative source reader', async () => {
    const target = row('selected-mail'), other = row('unrelated-mail')
    const statements: CompiledQuery[] = []
    let nowReplied = false
    const driver = new DummyDriver()
    driver.acquireConnection = async () => ({executeQuery:async(query:CompiledQuery)=>{
      statements.push(query)
      if(query.sql.includes('lead_intake_indexed_inquiries_v1')) return {rows:[target,other]
        .filter(mail=>query.parameters.includes(mail.id)).map(mail=>({...mail,replied:nowReplied}))}
      if(query.sql.includes('email_index_sources_v1')) return {rows:[source(target)]}
      return {rows:[]}
    }}) as never
    const db = new Kysely<any>({dialect:{createAdapter:()=>new PostgresAdapter(),createDriver:()=>driver,
      createIntrospector:db=>new PostgresIntrospector(db),createQueryCompiler:()=>new PostgresQueryCompiler()}})
    expect(await readMailInquiryCandidate(db,{...scope,emailMessageId:target.id,asOf}))
      .toMatchObject({emailMessageId:target.id,sourceRef:`email_message:${target.id}`})
    const base = statements.find(query=>query.sql.includes('lead_intake_indexed_inquiries_v1'))!
    expect(base.sql).toContain('AND m.id IN (')
    expect(base.parameters).toContain(target.id)
    expect(base.parameters).not.toContain(other.id)
    const read = statements.find(query=>query.sql.includes('email_index_sources_v1'))!
    expect(read.parameters).toContain(target.id)
    expect(read.parameters).not.toContain(other.id)
    nowReplied = true
    const sourceReadCount = statements.filter(query=>query.sql.includes('email_index_sources_v1')).length
    expect(await readMailInquiryCandidate(db,{...scope,emailMessageId:target.id,asOf})).toBeNull()
    expect(statements.filter(query=>query.sql.includes('email_index_sources_v1'))).toHaveLength(sourceReadCount)
    expect(indexedMailInquiryQuery(scope,asOf,{ids:[]}).compile(db).sql).toContain('AND false')
    nowReplied = false
    const accessModeCount = statements.filter(query=>query.sql==='SET TRANSACTION READ ONLY').length
    expect(await db.transaction().execute(trx=>readMailInquiryCandidate(trx,{...scope,emailMessageId:target.id,asOf})))
      .toMatchObject({emailMessageId:target.id})
    expect(statements.filter(query=>query.sql==='SET TRANSACTION READ ONLY')).toHaveLength(accessModeCount)
    await db.destroy()
  })

  it('uses the authoritative source query in complete batches and reads no more than a snapshot', async () => {
    const rows = Array.from({length:105},(_,index)=>row(`mail-${index}`))
    const statements: CompiledQuery[] = []
    const driver = new DummyDriver()
    driver.acquireConnection = async () => ({executeQuery:async(query:CompiledQuery)=>{
      statements.push(query)
      if(query.sql.includes('lead_intake_indexed_inquiries_v1')) return {rows}
      if(query.sql.includes('email_index_sources_v1')) return {rows:rows.filter(mail=>query.parameters.includes(mail.id)).map(mail=>source(mail))}
      return {rows:[]}
    }}) as never
    const db = new Kysely<any>({dialect:{createAdapter:()=>new PostgresAdapter(),createDriver:()=>driver,
      createIntrospector:db=>new PostgresIntrospector(db),createQueryCompiler:()=>new PostgresQueryCompiler()}})
    const result = await listMailInquiryCandidates(db,{...scope,asOf})
    expect(result.candidates).toHaveLength(105)
    expect(result.excluded).toEqual([])
    expect(statements[0].sql).toBe('SET TRANSACTION READ ONLY')
    const base = statements.find(query=>query.sql.includes('lead_intake_indexed_inquiries_v1'))!
    expect(base.sql).toContain('c.is_inquiry=true')
    expect(base.sql).toContain('c.class AS classification_class')
    expect(base.sql).not.toContain("c.class='signal'")
    expect(base.sql).not.toContain('inquiry_confidence>')
    expect(base.sql).toContain('sent.sent_at>m.received_at')
    expect(base.sql).toContain('sent.sent_at<=')
    expect(base.sql).toContain('email_message_effective_kind_v1')
    expect(base.sql).toContain('superseded_by_message_id')
    const reads = statements.filter(query=>query.sql.includes('email_index_sources_v1'))
    expect(reads).toHaveLength(2)
    expect(reads.map(query=>query.parameters.at(-1))).toEqual([100,5])
    for(const read of reads) for(const guard of ['no_ai_usage','sensitivity','email_sender_policy','email_sender_domain_policy','deleted_at'])
      expect(read.sql).toContain(guard)
    expect(statements.every(query=>!/\b(?:INSERT|UPDATE|DELETE)\b/.test(query.sql))).toBe(true)
    await db.destroy()
  })
})
