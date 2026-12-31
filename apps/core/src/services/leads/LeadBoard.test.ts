import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import { describe, expect, it } from 'vitest'
import { findExistingInquiryLead, inquiryLeadDuplicateQuery, leadInquiryCanonicalKey, mapLeadBoardPlan, type LeadField } from './LeadBoard'

const field = (key:string,name:string,field_type:string,labels:string[]=[]):LeadField => ({
  id:`id-${key}`,key,name,field_type,scope:'object',is_system:false,archived_at:null,retired_in_schema_version:null,
  config_json:field_type==='relation'?{target_entity_type_keys:['contact']}:{},
  options:labels.map((label,index)=>({id:`option-${key}-${index}`,key:`key_${index}`,label,archived_at:null})),
})
const fields = () => [field('status','Status','select',['Neu','Kontaktiert','Gewonnen','Verloren']),
  field('origin','Herkunft','select',['Manuell','SARA aus Mail','SARA aus Kontakt']),field('source','Quelle','select',['Mail','Kontakt']),
  field('contact','Kontakt','relation'),field('company','Firma','text')]
const plan = () => mapLeadBoardPlan({id:'board',primary_entity_type_id:'type'}, {id:'type',key:'lead',schema_version:19}, fields())
const dialect = {createAdapter:()=>new PostgresAdapter(),createDriver:()=>new DummyDriver(),
  createIntrospector:(db:Kysely<any>)=>new PostgresIntrospector(db),createQueryCompiler:()=>new PostgresQueryCompiler()}
const db = new Kysely<any>({dialect})
const input = {tenantId:'tenant',userId:'owner',mailId:'mail',threadId:'thread',contactId:'contact',asOf:new Date('2026-11-10T12:00:00Z')}

describe('existing Lead board mapping',()=>{
 it('uses existing option labels, text company and contact relation without mutating schema',()=>{
  const schema=fields(),before=JSON.stringify(schema)
  const mapped=mapLeadBoardPlan({id:'board',primary_entity_type_id:'type'},{id:'type',key:'lead',schema_version:19},schema)
  expect(mapped).toMatchObject({boardId:'board',entityTypeId:'type',schemaVersion:19,statusValue:'Neu',originValue:'SARA aus Mail',sourceValue:'Mail'})
  expect(mapped.fields.company?.field_type).toBe('text')
  expect(mapped.closedStatusOptionIds).toEqual(['option-status-2','option-status-3'])
  expect(JSON.stringify(schema)).toBe(before)
 })
 it('treats only an active confirmed Verworfen option as closed without inventing it',()=>{
  const schema=fields(),status=schema[0]!
  status.options.push({id:'dismissed',key:'verworfen',label:'  Verworfen  ',archived_at:null})
  status.options.push({id:'retired-dismissed',key:'old_verworfen',label:'Verworfen',archived_at:'2026-11-01T00:00:00Z'})
  const mapped=mapLeadBoardPlan({id:'board',primary_entity_type_id:'type'},{id:'type',key:'lead',schema_version:19},schema)
  expect(mapped.closedStatusOptionIds).toEqual(['option-status-2','option-status-3','dismissed'])
  expect(mapped.statusValue).toBe('Neu')
  expect(plan().closedStatusOptionIds).not.toContain('dismissed')
 })
 it('does not invent an option or choose an ambiguous/retired field',()=>{
  const missing=fields();missing[0]!.options=[]
  expect(()=>mapLeadBoardPlan({id:'board',primary_entity_type_id:'type'},{id:'type',key:'lead',schema_version:19},missing)).toThrow('required option')
  const ambiguous=fields();ambiguous.push({...ambiguous[0]!,key:'other-status'})
  expect(()=>mapLeadBoardPlan({id:'board',primary_entity_type_id:'type'},{id:'type',key:'lead',schema_version:19},ambiguous)).toThrow('ambiguous')
  expect(()=>mapLeadBoardPlan({id:'board',primary_entity_type_id:'type'},{id:'type',key:'lead',schema_version:19},fields().filter(field=>field.name!=='Firma'))).toThrow('Firma')
  const retired=fields();retired[3]!.archived_at='2026-11-01T00:00:00Z'
  expect(()=>mapLeadBoardPlan({id:'board',primary_entity_type_id:'type'},{id:'type',key:'lead',schema_version:19},retired)).toThrow('Kontakt')
 })
 it('does not reinterpret an unrelated relation as a contact field',()=>{
  const schema=fields();schema[3]!.config_json={target_entity_type_keys:['company']}
  expect(()=>mapLeadBoardPlan({id:'board',primary_entity_type_id:'type'},{id:'type',key:'lead',schema_version:19},schema)).toThrow('contact relation')
 })
 it('holds stable thread identity server-side without leaking the raw thread id into a business field',()=>{
  expect(leadInquiryCanonicalKey('thread')).toBe(leadInquiryCanonicalKey('thread'))
  expect(leadInquiryCanonicalKey('other')).not.toBe(leadInquiryCanonicalKey('thread'))
  expect(leadInquiryCanonicalKey('thread')).toMatch(/^mail_inquiry_[0-9a-f]{64}$/)
 })
})

describe('inquiry Lead duplicate existence probe',()=>{
 it('checks exact mail/thread and recent open contact Leads under tenant/current policy fences',()=>{
  const compiled=inquiryLeadDuplicateQuery(plan(),input).compile(db)
  expect(compiled.sql).toContain('data_change_field_observation')
  expect(compiled.sql).toContain('observation.source_ref')
  expect(compiled.sql).toContain('source.thread_id=')
  expect(compiled.sql).toContain('record.canonical_key=')
  expect(compiled.sql).toContain('ref.no_ai_usage')
  expect(compiled.sql).toContain('ref.owner_user_id=')
  expect(compiled.sql).toContain("edge.relationship_type='board_field_relation'")
  expect(compiled.sql).toContain('edge.is_active AND edge.valid_to IS NULL')
  expect(compiled.sql).toContain('value.option_id IN')
  expect(compiled.parameters).toContain('email_message:mail')
  expect(compiled.parameters).toContain('email_thread:thread')
  expect(compiled.parameters).toContain('tenant')
  expect(compiled.parameters).toContain('owner')
  expect(compiled.parameters).toContain(leadInquiryCanonicalKey('thread'))
  expect(compiled.parameters).toContainEqual(new Date('2026-08-12T12:00:00Z'))
 })
 it('does not attempt contact dedupe without a resolved contact',()=>{
  const compiled=inquiryLeadDuplicateQuery(plan(),{...input,contactId:null}).compile(db)
  expect(compiled.sql).not.toContain("edge.relationship_type='board_field_relation'")
  expect(compiled.parameters).not.toContain('contact')
 })
 it('withholds hidden/NoAI/historical duplicate ids rather than allowing another create',async()=>{
  const hidden=db.withPlugin({transformQuery:args=>args.node,transformResult:async()=>({rows:[{id:'PRIVATE',visible:false,reason:'same_thread'}]})})
  expect(await findExistingInquiryLead(hidden,plan(),input)).toEqual({reason:'existing_lead_unavailable',recordId:null})
 })
 it('returns a visible duplicate identity and leaves an empty probe genuinely empty',async()=>{
  const visible=db.withPlugin({transformQuery:args=>args.node,transformResult:async()=>({rows:[{id:'existing',visible:true,reason:'same_source_mail'}]})})
  expect(await findExistingInquiryLead(visible,plan(),input)).toEqual({reason:'same_source_mail',recordId:'existing'})
  expect(await findExistingInquiryLead(db,plan(),input)).toBeNull()
 })
})
