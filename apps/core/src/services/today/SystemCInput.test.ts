import {describe,it,expect,vi} from 'vitest'
import {todayBriefPageSchema,type TodayBriefPage} from '@sara/contracts'
import {DummyDriver,Kysely,PostgresAdapter,PostgresIntrospector,PostgresQueryCompiler,type CompiledQuery} from 'kysely'
import * as contextBudget from '../../ai-employees/canonical/runtime/contextBudget'
import type {Database} from '../../config/database'
import {buildSystemCInput,systemCPacketForModel,keepSystemCHandles,SystemCInputBuilder,searchSubscriptionReference,selectSystemCAppointments,systemCStableJson} from './SystemCInput'
import {systemCMessages} from './SystemCPrompt'
import {projectTodayPrepared} from './TodayPreparedProjection'
import {runWithDatabaseTenantContext} from '../DatabaseTenantContext'
import {OwnerStatementService} from '../atomic-units/OwnerStatementService'
import {EmailRetrievalGatewayService,type EmailMessageDetailResult} from '../retrieval/EmailRetrievalGatewayService'
vi.mock('./TestObjectRegistryProjection',()=>({markSavedTestObjectTree:async(_db:unknown,_tenant:unknown,value:unknown)=>value}))
const readSystemCSubjects=vi.hoisted(()=>vi.fn(async(_scope:unknown,subjects:readonly unknown[])=>
 subjects.map(()=>({records:[],omittedCount:0}))))
vi.mock('../read-adapters/KnowledgeAtomicReadGateway',()=>({KnowledgeAtomicReadGateway:class {readSystemCSubjects=readSystemCSubjects}}))
const page:TodayBriefPage={greeting:{name:'Alex',part:'morning'},summary:[],day:{dateLabel:'',now:0,from:0,to:1440,events:[],nextDays:[]},items:[],atHand:{resume:{title:'',summary:'',prepared:'',stamp:''},recent:[],tasks:{total:0,items:[]},priorities:[]},learned:[],work:[],evening:{summary:'',groups:[],tomorrow:[]},visiblePerSection:5}
const base={page,date:'2026-11-10',snapshot_at:'2026-11-10T07:45:00Z',time_zone:'Europe/Vienna',isTest:(r:Record<string,any>)=>r.is_test===true}
const source=(ref:string,at:string,extra={})=>({kind:'Benachrichtigung' as const,row:{ref,title:'Offene Anmeldung',summary:'Vollständiger Text',at,...extra}})
const markdownHandles=(text:string)=>Array.from(text.matchAll(/^(?:### |Eigene Quelle |- )\[(\d+)\]/gm),match=>Number(match[1]))
function inputFixture(rows:(query:CompiledQuery)=>unknown[]) {
 const driver=new DummyDriver()
 driver.acquireConnection=async()=>({
  executeQuery:async <Row>(query:CompiledQuery)=>({rows:rows(query) as Row[]}),
  streamQuery:async function*(){},
 })
 return new Kysely<Database>({dialect:{createAdapter:()=>new PostgresAdapter(),
  createDriver:()=>driver,createIntrospector:instance=>new PostgresIntrospector(instance),
  createQueryCompiler:()=>new PostgresQueryCompiler()}})
}
describe('System C input boundary',()=>{
 it('takes the mails that hold a reference, and none that is only similar',async()=>{
  const scope={tenantId:'00000000-0000-4000-8000-000000000001',userId:'00000000-0000-4000-8000-000000000002'}
  const found={records:[{ref:'email_message:hit'}],readable:true}
  const questionRanking=vi.fn().mockResolvedValueOnce({...found,text_search:{matched_count:1}}).mockResolvedValueOnce(found)
  expect(await searchSubscriptionReference({questionRanking},scope as never,'4711 0815')).toEqual({refs:new Set(['email_message:hit']),complete:true})
  expect(questionRanking).toHaveBeenCalledWith({...scope,question:'4711 0815',queryTerms:['4711 0815']})
  // Without a searchable term the mail search orders by closeness and reports no word hits.
  expect(await searchSubscriptionReference({questionRanking},scope as never,'4')).toEqual({refs:new Set(),complete:false})
 })
 it('sends the complete saved text for every prepared revision that has it',()=>{
  const document={artifact_ref:'sheet',title:'Prepared sheet',at:base.snapshot_at,
   revision_created_at:base.snapshot_at,href:'/work',message_ref:'chat_message:delivery',source_refs:[]}
  const latestSummary='Recorded instalment background. '.repeat(15)+'Reply due on 12 November.'
  const olderSummary='Earlier calculation: EUR 1,000.'
  const prepared=projectTodayPrepared([
   {...document,revision_ref:'latest',revision_number:'3',summary:latestSummary},
   {...document,revision_ref:'older',revision_number:'2',summary:olderSummary},
   {...document,revision_ref:'legacy',revision_number:'1'},
  ])
  const savedPage=todayBriefPageSchema.parse({...page,prepared})
  const built=buildSystemCInput({...base,page:savedPage})
  const {sources}=built.packet
  const sent=systemCMessages(built,'')[1].content
  expect(sources.map(source=>[built.handle_map[source.source].ref,source.summary,source.summary_truncated])).toEqual([
   ['artifact_revision:latest',latestSummary,undefined],
   ['artifact_revision:legacy','',undefined],
   ['artifact_revision:older',olderSummary,undefined],
  ])
  for(const entry of sources){
   const block=sent.split('\n\n').find(value=>value.startsWith(`### [${entry.source}] `))
   expect(block).toBeDefined()
   if(entry.summary)expect(block).toContain(`\nsummary: ${entry.summary}`)
   else expect(block).not.toContain('\nsummary:')
  }
 })
 it('preserves registry flags at the stored-page validation boundary',async()=>{
  const marked={...page,items:[{id:'notification:registered',ref:'notification:registered',section:'know',is_test:true,
    title:'Anmeldung prüfen',paragraphs:['Eine gewöhnliche Beschreibung.'],mark:{kind:'initials',text:'A',name:'Alex'},
    basis:{kind:'confirmed'},actions:[],sources:[]}]}
  const scope={tenantId:'tenant-a',userId:'user-a'}
  const db=inputFixture(({sql})=>{
   if(sql.includes('from "lagebild_section"'))return [{
    section:'today',state:'ready',dirty_version:1,payload:{today:{page:marked}},
   }]
   return []
  })
  const builder=new SystemCInputBuilder(db)
  const ownerStatement=vi.spyOn(OwnerStatementService.prototype,'getCurrentOwnerStatement').mockResolvedValue(null)
  vi.spyOn(builder,'bResults').mockResolvedValue(undefined)
  try{
   const built=await runWithDatabaseTenantContext(scope,()=>builder.build(scope,new Date('2026-11-10T07:45:00Z'),'Europe/Vienna'))
   expect(built.packet.sources).toEqual([]);expect(built.test_count).toBe(1)
   expect(readSystemCSubjects).toHaveBeenCalledTimes(1)
   expect(readSystemCSubjects).toHaveBeenCalledWith(scope,[{objectType:'user',objectId:scope.userId}])
   readSystemCSubjects.mockResolvedValueOnce([null] as never)
   const revoked=await runWithDatabaseTenantContext(scope,()=>builder.build(scope,new Date('2026-11-10T07:45:00Z'),'Europe/Vienna'))
   expect(readSystemCSubjects).toHaveBeenCalledTimes(2)
   expect(JSON.stringify(revoked)).toContain('Knowledge unavailable for source subject (user).')
   expect(revoked.packet.sources).toEqual([])
  }finally{
   ownerStatement.mockRestore()
   await db.destroy()
  }
 })
 it('denies a different tenant or user before reading or storing a snapshot',async()=>{
  const builder=new SystemCInputBuilder({} as any),scope={tenantId:'tenant-a',userId:'user-a'}
  for(const actor of [{tenantId:'tenant-b',userId:'user-a'},{tenantId:'tenant-a',userId:'user-b'}]){
   await runWithDatabaseTenantContext(actor,async()=>{
    await expect(builder.build(scope,new Date(),'Europe/Vienna')).rejects.toThrow('TODAY_USER_CONTEXT_REQUIRED')
    await expect(builder.saveSnapshot(scope,{} as any,{} as any)).rejects.toThrow('TODAY_USER_CONTEXT_REQUIRED')
   })
  }
 })
 it('carries old and indirect mail labels per authorized origin in the model packet',async()=>{
  const scope={tenantId:'00000000-0000-4000-8000-000000000001',userId:'00000000-0000-4000-8000-000000000002'}
  const [old,denied,newer,account]=[
   '00000000-0000-4000-8000-000000000011','00000000-0000-4000-8000-000000000012',
   '00000000-0000-4000-8000-000000000013','00000000-0000-4000-8000-000000000014',
  ]
  const mailRef=(id:string)=>`email_message:${id}`
  const sheetRef='artifact_revision:sheet'
  const prepared={ref:sheetRef,artifact_ref:'sheet',revision_ref:'sheet',revision_number:'1',title:'Prepared sheet',
   at:base.snapshot_at,revision_created_at:base.snapshot_at,href:'/work',source:'background',
   key:'sheet',key_kind:'artifact_instance.public_id',matter_unknown:true,older:[],
   source_refs:[mailRef(old),mailRef(denied),mailRef(newer),mailRef(old)]}
  const report={id:'report',state:'neu',source_ref:'workplanner_run:report',title:'B report',original_sentence:'Retained report text',
   source_label:'Workplanner',subject_label:'Prepared sheet',created_at:base.snapshot_at,
   admitted_subject_refs:[sheetRef],admitted_source_refs:[mailRef(newer),mailRef(denied),mailRef(old)]}
  const queries:CompiledQuery[]=[]
  const db=inputFixture(query=>{
   queries.push(query)
   if(query.sql.includes('from "lagebild_section"'))return [{
    section:'today',state:'ready',dirty_version:1,payload:{today:{page:{...page,prepared:[prepared]}}},
   }]
   if(query.sql.includes('SELECT ia.id, ia.status'))return [{id:account,status:'active'}]
   // The canonical mailbox query admits two originals. Reverse its result order to exercise the stored origin positions.
   if(query.sql.includes('AS timestamp'))return [
    {id:newer,subject:'New original',from_name:'New sender',timestamp:new Date(base.snapshot_at)},
    {id:old,subject:'Old original',from_name:'Old sender',timestamp:new Date('2026-07-01T10:00:00Z')},
   ]
   if(query.sql.includes(' AS triage_route'))return [
    {id:newer,gate_state:'done',gate_decision:'quarantine'},
    {id:old,folder_role:'spam',gate_state:'done',gate_decision:'drop'},
   ]
   if(query.sql.includes('AS authority_delivery_sender'))return [{email_id:old,authority_delivery_sender:true}]
   return []
  })
  const builder=new SystemCInputBuilder(db)
  const ownerStatement=vi.spyOn(OwnerStatementService.prototype,'getCurrentOwnerStatement').mockResolvedValue(null)
  const detail=vi.spyOn(EmailRetrievalGatewayService.prototype,'messageDetail').mockResolvedValue({
   message:{body_source:'body_text',body_preview:'Original excerpt',body_chars:16,mail_labels:['spam','drop']},
  } as EmailMessageDetailResult)
  vi.spyOn(builder,'bResults').mockResolvedValue({enabled:true,rows:[report],available:1,withheld:0})
  try{
   const built=await runWithDatabaseTenantContext(scope,()=>builder.build(scope,new Date(base.snapshot_at),base.time_zone))
   const sent=systemCMessages(built,'')[1].content
   const {sources}=built.packet
   const oldOrigin={origin_position:1,mail_labels:['spam','drop']}
   const newerOrigin={origin_position:3,mail_labels:['quarantine']}
   expect(sources).toHaveLength(2)
   expect(sources[0]).toMatchObject({source:1,kind:'B-Ergebnis',summary:report.original_sentence,
    mail_origins:[{...newerOrigin,origin_position:1},{...oldOrigin,origin_position:3}]})
   expect(sources[0].origin_titles).toBeUndefined()
   expect(sources[1]).toMatchObject({source:2,kind:'Vorbereitetes Blatt',mail_origins:[oldOrigin,newerOrigin],
    origin_titles:[{...oldOrigin,subject:'Old original'},{...newerOrigin,subject:'New original'}]})
   expect(sources[1].source_body_excerpts).toMatchObject([{...oldOrigin,text:'Original excerpt'}])
   const firstBlock=sent.split('\n\n').find(value=>value.startsWith('### [1] B report'))
   const secondBlock=sent.split('\n\n').find(value=>value.startsWith('### [2] Prepared sheet'))
   expect(firstBlock).toContain('mail_origins: (origin_position: 1; mail_labels: quarantine); (origin_position: 3; mail_labels: spam, drop)')
   expect(secondBlock).toContain('mail_origins: (origin_position: 1; mail_labels: spam, drop); (origin_position: 3; mail_labels: quarantine)')
   expect(secondBlock).toContain('origin_titles: (origin_position: 1; mail_labels: spam, drop; sender: Old sender; subject: Old original; truncated: nein); (origin_position: 3; mail_labels: quarantine; sender: New sender; subject: New original; truncated: nein)')
   expect(secondBlock).toContain('source_body_excerpts: (origin_position: 1; mail_labels: spam, drop; text: Original excerpt;')
   expect(built.handle_map[1].ref).toBe('b_result:report')
   expect(built.handle_map[2].ref).toBe(sheetRef)
   for(const id of [old,denied,newer])expect(sent).not.toContain(id)
   const authorization=queries.filter(query=>query.sql.includes('AS timestamp'))
   expect(authorization).toHaveLength(1)
   expect(authorization[0].sql).toContain('mr.no_ai_usage')
   expect(authorization[0].parameters.filter(value=>value===newer||value===denied||value===old))
    .toEqual([newer,denied,old,newer,denied,old])
   expect(queries.filter(query=>query.sql.includes(' AS triage_route')).map(query=>query.parameters))
    .toEqual([[scope.tenantId,[newer,old]]])
   const assessments=queries.filter(query=>query.sql.includes('proactive_mail_assessment_page'))
   expect(assessments).toHaveLength(1)
   expect(assessments[0].parameters).toContainEqual([newer,old])
   expect(assessments[0].parameters).not.toContainEqual(expect.arrayContaining([denied]))
   expect(detail).toHaveBeenCalledTimes(1)
   expect(detail).toHaveBeenCalledWith({...scope,messageRef:mailRef(old)})
  }finally{
   detail.mockRestore()
   ownerStatement.mockRestore()
   await db.destroy()
  }
 })
 it('carries qualification and reports a missing assessment row at its admitted B-result origin',async()=>{
  const scope={tenantId:'00000000-0000-4000-8000-000000000001',userId:'00000000-0000-4000-8000-000000000002'}
  const assessed='00000000-0000-4000-8000-000000000011'
  const missing='00000000-0000-4000-8000-000000000012'
  const sourceRefs=[`email_message:${assessed}`,`email_message:${missing}`]
  const dueAt='2026-11-11T08:30:00.000Z'
  const db=inputFixture(({sql})=>{
   if(sql.includes('from "lagebild_section"'))return [{
    section:'today',state:'ready',dirty_version:1,payload:{today:{page}},
   }]
   if(sql.includes('SELECT ia.id, ia.status'))return [{id:'00000000-0000-4000-8000-000000000013',status:'active'}]
   if(sql.includes('AS timestamp'))return [
    {id:missing,subject:'Second original',timestamp:new Date(base.snapshot_at)},
    {id:assessed,subject:'First original',timestamp:new Date(base.snapshot_at)},
   ]
   if(sql.includes('proactive_mail_assessment_page'))return [{
    id:assessed,status:'complete',important:true,urgent:false,reason:`Review email_message:${assessed}`,
    needs_decision:true,due_at:new Date(dueAt),info_sent:true,
    processing:{
     precheck:{priority:'high'},
     deterministic:{importance_band:'high',urgency_band:'normal',importance_score:91,urgency_score:53},
     reply_judgment:{state:'required',reason:`Reply about ${assessed}`,source:'saved judgment'},
    },
   }]
   return []
  })
  const builder=new SystemCInputBuilder(db)
  const ownerStatement=vi.spyOn(OwnerStatementService.prototype,'getCurrentOwnerStatement').mockResolvedValue(null)
  vi.spyOn(builder,'bResults').mockResolvedValue({enabled:true,available:1,withheld:0,rows:[{
   id:'report',state:'neu',source_ref:'workplanner_run:report',title:'B report',original_sentence:'Retained report text',
   created_at:base.snapshot_at,admitted_subject_refs:[],admitted_source_refs:sourceRefs,
  }]})
  try{
   const {packet}=await runWithDatabaseTenantContext(scope,()=>builder.build(scope,new Date(base.snapshot_at),base.time_zone))
   expect(packet.sources).toHaveLength(1)
   expect(packet.sources[0].mail_origins).toEqual([
    {origin_position:1,mail_labels:[],qualification:{
     mail_assessment:{status:'complete',important:true,urgent:false,reason:'Review email_message:[internal reference]',
      needs_decision:true,due_at:dueAt},
     precheck_priority:'high',lane_d:{importance_band:'high',urgency_band:'normal'},
     reply_judgment:{state:'required',reason:'Reply about [internal reference]'},
    }},
    {origin_position:2,mail_labels:[],qualification:null},
   ])
   expect(packet.limitations.filter(note=>note.startsWith('Mail qualification unavailable'))).toEqual([
    'Mail qualification unavailable for 1 admitted mail origins; the assessment reader returned no row.',
   ])
  }finally{
   ownerStatement.mockRestore()
   await db.destroy()
  }
 })
 it('passes the full dated info to C so a supporting old mail date cannot hide its actual event date',()=>{
  const summary='Supporting history. '.repeat(40)+'The event is on 11 November 2026.'
  const result=buildSystemCInput({...base,additional_sources:[{kind:'Today-Info',row:{ref:'notification:info',title:'Meeting tomorrow',summary,at:'2026-11-10T09:40:00Z'}}]})
  expect(result.packet.sources[0].summary).toBe(summary)
  expect(result.packet.sources[0].at).toBe('2026-11-10T09:40:00Z')
  expect(result.packet.sources[0].summary_truncated).toBeUndefined()
 })
 it('has stable handles/hash despite input order and snapshot clock; content changes invalidate it',()=>{
  const sources=[source('notification:b','2026-11-09T08:00:00Z'),source('notification:a','2026-11-08T08:00:00Z')]
  const a=buildSystemCInput({...base,additional_sources:sources})
  const b=buildSystemCInput({...base,snapshot_at:'2026-11-10T08:00:00Z',additional_sources:[...sources].reverse()})
  expect(a.input_hash).toBe(b.input_hash);expect(a.handle_map).toEqual(b.handle_map)
  expect(buildSystemCInput({...base,additional_sources:[source('notification:a','2026-11-08T08:00:00Z',{summary:'Neuer Stand'})]}).input_hash).not.toBe(a.input_hash)
 })
 it('removes registered tests before the packet and explicitly retains shortened originals',()=>{
  const result=buildSystemCInput({...base,additional_sources:[source('notification:a','',{summary:'x'.repeat(500)}),source('notification:test','',{is_test:true})]})
  expect(result.test_count).toBe(1);expect(result.packet.sources).toHaveLength(1)
  expect(result.packet.sources[0].summary).toHaveLength(400);expect(result.handle_map[1].original.summary).toHaveLength(500)
  expect(result.packet.limitations.join(' ')).toContain('shortened')
 })
 it('never silently drops open work to satisfy the budget',()=>{
  const result=buildSystemCInput({...base,max_tokens:10,additional_sources:[source('notification:a','')]})
  expect(result.over_budget).toBe(true);expect(result.packet.sources).toHaveLength(1);expect(result.omitted_count).toBe(0)
  expect(result.packet.limitations.join(' ')).toContain('no model call')
 })
 it('sizes the exact model user message with repeated knowledge assessments',()=>{
  const assessment={status:'confirmed',reason:'Shared evidence. '.repeat(60)}
  const knowledge=Array.from({length:12},(_,index)=>({
   ref:`atomic_unit:${String(index).padStart(2,'0')}`,value:`Statement ${index}`,assessment,
  }))
  const max_tokens=8000
  const estimate=vi.spyOn(contextBudget,'estimateTextTokensConservative')
  try{
   const result=buildSystemCInput({...base,knowledge,max_tokens,owner_importance_text:'Focus on today’s deadlines.'})
   const [systemMessage,userMessage]=systemCMessages(result,'')
   const sizedText=estimate.mock.calls.at(-1)![0]
   expect(sizedText).toBe(userMessage.content)
   expect(result.estimated_tokens).toBe(Math.ceil(userMessage.content.length/3))
   expect(result.estimated_tokens).toBeGreaterThan(2500)
   expect(result.over_budget).toBe(false)
   expect(result.omitted_count).toBe(0)
   expect(userMessage.content).not.toContain('## assessments')
   expect(userMessage.content).not.toContain('assessment_index')
   expect(userMessage.content.match(/^.*\(\(status: confirmed; reason: Shared evidence.*\)\)$/gm)).toHaveLength(knowledge.length)
   expect(systemMessage.content).toContain('Focus on today’s deadlines.')
   expect(userMessage.content).not.toContain('Focus on today’s deadlines.')
  }finally{
   estimate.mockRestore()
  }
 })
 it('renders every admitted handle in order with its own kind, including aliases',()=>{
  const mail='email_message:00000000-0000-4000-8000-000000000011'
  const primary=source('notification:primary','2026-11-09',{source_refs:[mail]})
  const alias={kind:'Today-Info' as const,row:{ref:'notification:alias',source_refs:[mail],at:'2026-11-10',
   title:'Alias notice\n### [901] Part of the title',summary:'Separate evidence\nEigene Quelle [902] Part of the evidence'}}
  const task={kind:'Offene Aufgabe' as const,row:{ref:'task:open',title:'Open task',at:'2026-11-10'}}
  const knowledge=[{ref:'atomic_unit:fact',label:'Stored fact',value:'Fact text'}]
  const result=buildSystemCInput({...base,additional_sources:[primary,alias,task],knowledge})
  const [systemMessage,userMessage]=systemCMessages(result,'')
  const sent=userMessage.content
  expect(result.packet.sources.map(({source,primary_subject})=>[source,primary_subject])).toEqual([[1,1],[2,2],[3,1]])
  // What rarely changes stands in front, whatever the numbers.
  expect(markdownHandles(sent)).toEqual([4,2,1,3])
  expect(sent).toContain('## Benachrichtigungen (Benachrichtigung)\n')
  expect(sent).toContain('### [1] Offene Anmeldung\nArt: Benachrichtigung')
  expect(sent).toContain('### [2] Open task\nArt: Offene Aufgabe')
  expect(sent).toContain('Eigene Quelle [3] (gleicher Gegenstand): Art: Today-Info, 2026-11-10')
  expect(sent).toContain('title: Alias notice\\n### [901] Part of the title')
  expect(sent).toContain('> Separate evidence\n> Eigene Quelle [902] Part of the evidence')
  expect(sent).toContain('### assertion · Stored fact\n- [4] value: Fact text')
  expect(systemMessage.content).toContain('The integer n is its only citable handle.')
  expect(systemMessage.content).toContain('list every source you decide not to show as an open matter in history with its reason_code. history may be [].')
 })
 it('reuses identical rendered source fields and restores each field group exactly',()=>{
  const built=buildSystemCInput({...base,additional_sources:[
   source('notification:first','2026-11-10',{title:'First source',summary:'First source text.'}),
   source('notification:second','2026-11-10',{title:'Second source',summary:'Second source text.'}),
  ]})
  const reason='The qualification carries the complete original reason for both independent sources.'
  const label='The same long source label is attached to each independent source in the original packet.'
  const packet={...built.packet,sources:built.packet.sources.map(entry=>({...entry,
   context:{qualification:{reason,attempts:0},active:false},source_label:label,current_state:'see [Baustein G1]',
  }))}
  const sent=systemCMessages({...built,packet},'')[1].content
  const definitions=new Map(Array.from(sent.matchAll(/^- \[Baustein (G\d+)\] (.*)$/gm),match=>[match[1],match[2]] as const))
  expect(definitions.size).toBe(2)
  expect(definitions.has('G1')).toBe(false)
  const restored=sent.replace(/^(context: |source_label: )see \[Baustein (G\d+)\]$/gm,(_line,prefix,id)=>prefix+definitions.get(id))
  for(const {source,title} of packet.sources){
   const block=restored.split('\n\n').find(value=>value.startsWith(`### [${source}] ${title}`))
   expect(block).toContain(`context: qualification: (reason: ${reason}; attempts: 0); active: nein`)
   expect(block).toContain(`source_label: ${label}`)
   expect(block).toContain('current_state: see [Baustein G1]')
  }
  expect(markdownHandles(sent)).toEqual(packet.sources.map(entry=>entry.source))
  expect(sent).not.toMatch(/^\s*[\w.-]+:\s*[\[{]/m)
 })
 it('renders shared prose once and sizes the exact message while retaining every source and assertion handle',()=>{
  const repeated='A long background sentence repeated across independent sources.'
  const shared='A long shared summary that explains the issue and the decision.'
  const fact='A long knowledge assertion about the current operating procedure.'
  const additional_sources=[
   source('notification:first','2026-11-10',{title:'Shared summary!',summary:shared}),
   source('notification:second','2026-11-11',{title:'shared  summary',summary:shared.toUpperCase()}),
   source('notification:sheet','2026-11-10',{title:'Prepared case',summary:'The notice adds a separate follow-up.'}),
   {kind:'Vorbereitetes Blatt' as const,row:{ref:'artifact_revision:sheet',title:'Prepared case',summary:`Prepared findings.\n${repeated}`}},
   {kind:'Today-Info' as const,row:{ref:'info:one',title:'First original',summary:`First details.\n${repeated}`}},
   {kind:'Today-Info' as const,row:{ref:'info:two',title:'Second original',summary:`Second details.\n${repeated}`}},
  ]
  const knowledge=[
   {ref:'atomic_unit:first',label:'First assertion',value:{type:'string',value:fact},
    observed_at:'2026-11-09T15:22:00Z',authority_class:'source_explicit',
    assessment:{status:'confirmed',confirmation_state:'system_confirmed',support_state:'supported'}},
   {ref:'atomic_unit:second',label:'Second assertion',value:{type:'string',value:fact.toUpperCase()},
    observed_at:'2026-11-09T19:11:00Z',authority_class:'user_explicit',subject_ref:'notification:first',
    assessment:{status:'tentative',confirmation_state:'system_confirmed',support_state:'disputed'}},
  ]
  const estimate=vi.spyOn(contextBudget,'estimateTextTokensConservative')
  try{
   const result=buildSystemCInput({...base,additional_sources,knowledge})
   const snapshot=systemCStableJson({packet:result.packet,handle_map:result.handle_map})
   const sent=systemCMessages(result,'')[1].content
   expect(estimate.mock.calls.at(-1)?.[0]).toBe(sent)
   expect(result.estimated_tokens).toBe(Math.ceil(sent.length/3))
   expect(systemCStableJson({packet:result.packet,handle_map:result.handle_map})).toBe(snapshot)
   expect(result.packet.sources).toHaveLength(additional_sources.length)
   expect(result.packet.knowledge).toHaveLength(knowledge.length)
   expect(markdownHandles(sent).sort((a,b)=>a-b)).toEqual([
    ...result.packet.sources,...result.packet.knowledge,
   ].map(({source})=>source).sort((a,b)=>a-b))
   const handle=(ref:string)=>Object.entries(result.handle_map).find(([,entry])=>entry.ref===ref)?.[0]
   const notice=handle('notification:sheet')
   // Each stands at its own place, so a new notice leaves the sheet's text as it was.
   expect(sent).toContain(`Eigene Quelle [${notice}] (gleicher Gegenstand wie [${handle('artifact_revision:sheet')}]): Art: Benachrichtigung, 2026-11-10\n`)
   expect(sent).toContain(`Text aus [${notice}]: The notice adds a separate follow-up.`)
   const duplicate=handle('notification:second')
   expect(sent).toContain(`Eigene Quelle [${duplicate}] (gleicher Gegenstand wie [${handle('notification:first')}]): Art: Benachrichtigung, 2026-11-11`)
   expect(sent).not.toContain(shared.toUpperCase())
   const lines=sent.split('\n')
   for(const {source,kind} of result.packet.sources){
    const index=lines.findIndex(line=>line.startsWith(`### [${source}] `)||line.startsWith(`Eigene Quelle [${source}] `))
    expect(index).toBeGreaterThanOrEqual(0)
    const art=lines[index].startsWith('### ')?lines[index+1]:lines[index]
    expect(art).toContain(`Art: ${kind}`)
   }
   // Once in the only sheet, once for the two notices: a section says nothing about another one.
   expect(sent.split(repeated)).toHaveLength(3)
   expect(sent.match(/^> \[Baustein H1\]$/gm)).toHaveLength(2)
   expect(sent).toContain(`### Wiederkehrende Textbausteine\n- [Baustein H1] ${repeated}`)
   expect(sent).not.toMatch(/^\s*[\w.-]+:\s*[\[{]/m)
   expect(sent).not.toContain('## assessments')
   const [,defaultsLine,group,line,secondGroup,secondLine]=sent.split('\n').slice(sent.split('\n').indexOf('## Wissen'))
   const defaults=Object.fromEntries(defaultsLine.slice('Ohne Angabe gilt: '.length,-1).split('; ').map(field=>field.split(': ')))
   const [,kind,label]=group.match(/^### (.+) · (.+)$/)!,[,,aliasLabel]=secondGroup.match(/^### (.+) · (.+)$/)!
   const [,primary,wording,observed,status]=line.match(/^- \[(\d+)\] (.+?) \((.+?); \(status: (\w+)\)\)$/)!
   const [,alias,sharedWith,aliasObserved,authority,aliasStatus,support,aboutSource,aliasWording]=secondLine.match(
    /^- \[(\d+)\] gleich \[(\d+)\] \((.+?); authority_class: (\w+); \(status: (\w+); support_state: (\w+)\); betrifft \[(\d+)\]; wording: (.+)\)$/,
   )!
   expect(sharedWith).toBe(primary)
   const toInstant=(time:string)=>{
    const [,day,month,hour,minute]=time.match(/^(\d{2})\.(\d{2})\. (\d{2}):(\d{2})$/)!
    return new Date(`2026-${month}-${day}T${hour}:${minute}:00+01:00`).toISOString().replace('.000Z','Z')
   }
   const restored=[
    {source:Number(primary),kind,label,value:{type:'string',value:wording},observed_at:toInstant(observed),
     about_sources:[],authority_class:defaults.authority_class,
     assessment:{status,confirmation_state:defaults.confirmation_state,support_state:defaults.support_state}},
    {source:Number(alias),kind,label:aliasLabel,value:{type:'string',value:aliasWording},observed_at:toInstant(aliasObserved),
     about_sources:[Number(aboutSource)],authority_class:authority,
     assessment:{status:aliasStatus,confirmation_state:defaults.confirmation_state,support_state:support}},
   ]
   expect(restored).toEqual(result.packet.knowledge)

   const withNestedFields={...result,packet:{...result.packet,feedback:[{
    unknown:{record:{at:'2025-01-03T22:17:00Z',active:false,count:0,skip:null},
     list:['one',true,0,null,''],empty:[],other:{nested:{found:true}}},
   }]}}
   const nested=systemCMessages(withNestedFields,'')[1].content
   expect(nested).toContain('unknown: (record: (at: 03.01.2025 23:17; active: nein; count: 0); list: one, ja, 0; other: (nested: (found: ja)))')
   expect(nested).not.toContain('skip:')
   expect(nested).not.toContain('empty:')

   const distinct=buildSystemCInput({...base,
    additional_sources:additional_sources.map((entry,index)=>({
     ...entry,row:{...entry.row,title:`${entry.row.title} ${index}`,summary:entry.row.summary.replace(repeated,`${repeated} ${index}`)},
    })),
    knowledge:knowledge.map((row,index)=>({...row,value:{...row.value,value:`${row.value.value} ${index}`}})),
   })
   expect(systemCMessages(distinct,'')[1].content.length).toBeGreaterThan(sent.length)
  }finally{
   estimate.mockRestore()
  }
 })
 it('keeps number, place and wording of what the model already saw, and leaves nothing out',()=>{
  const notice=(name:string,at:string)=>source(`notification:${name}`,at,{title:`Notice ${name}`,summary:`Text of notice ${name}.`})
  const sheet=(name:string)=>({kind:'Vorbereitetes Blatt' as const,row:{ref:`artifact_revision:${name}`,title:`Sheet ${name}`,summary:`Findings of sheet ${name}.`,at:'2026-11-01'}})
  const fact=(name:string,label='Fact')=>({ref:`atomic_unit:${name}`,label,value:`Knowledge ${name}`,subject_ref:'notification:b'})
  const edition=(snapshot_at:string,additional_sources:Parameters<typeof buildSystemCInput>[0]['additional_sources'],knowledge:Array<Record<string,any>>)=>
   buildSystemCInput({...base,snapshot_at,additional_sources,knowledge,limitations:[]})
  const known=(input:ReturnType<typeof edition>)=>({entries:Object.entries(input.handle_map).map(([handle,{kind,ref}])=>({handle:Number(handle),kind,ref})), additions:input.packet.additions!})
  const first=keepSystemCHandles(edition('2026-11-10T07:45:00Z',[notice('b','2026-11-08'),notice('d','2026-11-09'),sheet('one')],[fact('m'),fact('x','Other'),fact('z')]),null)
  const plain=edition('2026-11-10T09:45:00Z',[notice('a','2026-11-01'),notice('b','2026-11-08'),notice('d','2026-11-09'),sheet('one')],[fact('c'),fact('m'),fact('x','Other'),fact('z')])
  const second=keepSystemCHandles(plain,known(first))
  const numberOf=(input:typeof first,ref:string)=>Number(Object.entries(input.handle_map).find(([,entry])=>entry.ref===ref)?.[0])
  for(const {ref} of Object.values(first.handle_map))expect(numberOf(second,ref),ref).toBe(numberOf(first,ref))
  // The new assertion follows the known ones, the new and older notice the known notices.
  const text=systemCPacketForModel(second.packet),before=systemCPacketForModel(first.packet)
  const knownPart=before.slice(0,before.indexOf('\n\n## Benachrichtigungen'))
  expect(knownPart).toContain('Knowledge z')
  expect(text.startsWith(knownPart)).toBe(true)
  expect(text.indexOf('Knowledge c')).toBeGreaterThan(text.indexOf('Knowledge z'))
  expect(text.indexOf('Notice a')).toBeGreaterThan(text.indexOf('Notice d'))
  expect(text.indexOf('# Today input')).toBeGreaterThan(text.indexOf('Notice a'))
  // Every entry with every field, compared by identity instead of number.
  const content=(input:typeof first)=>{
   const ref=(handle:number|undefined)=>handle===undefined?undefined:input.handle_map[handle].ref
   return [...input.packet.sources.map(entry=>({...entry,source:ref(entry.source)})),
    ...input.packet.knowledge.map(entry=>({...entry,source:ref(entry.source),about_sources:entry.about_sources.map(ref).sort()}))]
    .map(({primary_subject:_group,...entry}:any)=>systemCStableJson(entry)).sort()
  }
  expect(content(second)).toEqual(content(plain))
  // Later additions have sections of their own; after many of them everything is put together again.
  expect(text.match(/^## Wissen$/gm)).toHaveLength(2)
  const anew=systemCPacketForModel(keepSystemCHandles(plain,{...known(second),additions:Array.from({length:100},(_,index)=>index+5)}).packet)
  expect(anew.match(/^## Wissen$/gm)).toHaveLength(1)
  expect(second).toMatchObject({input_hash:plain.input_hash,content_hash:plain.content_hash})
  // The same content again: nothing but the state at the end differs.
  const third=keepSystemCHandles(edition('2026-11-10T11:45:00Z',[sheet('one'),notice('d','2026-11-09'),notice('a','2026-11-01'),notice('b','2026-11-08')],[fact('z'),fact('c'),fact('x','Other'),fact('m')]),known(second))
  const upTo=(value:string)=>value.slice(0,value.indexOf('# Today input'))
  expect(upTo(systemCPacketForModel(third.packet))).toBe(upTo(text))
  expect(third.content_hash).toBe(second.content_hash)
 })
 it('sizes an oversized packet with 899 open notifications at most 20 times and preserves its baseline',()=>{
  const additional_sources=Array.from({length:899},(_,index)=>
   source(`notification:${String(index+1).padStart(3,'0')}`,base.snapshot_at,{status:'open'}))
  const estimate=vi.spyOn(contextBudget,'estimateTextTokensConservative')
  try{
   const result=buildSystemCInput({...base,max_tokens:1000,additional_sources})
   expect(estimate.mock.calls.length).toBeLessThanOrEqual(20)
   expect(result).toMatchObject({
    input_hash:'c1ec4d1548b6c9b949e0173d3098089a4a79e97e42c9459e09e89ca5fa7fbb17',
    content_hash:'013daec39dc8fca18dc1c207e094d2b0e160279e94691b2bc4dc1749f041d2b4',
    omitted_count:0,
    over_budget:true,
   })
   // The S1 baseline was the stored packet before the over-budget diagnostic.
   const storedPacket=systemCStableJson({...result.packet,limitations:result.packet.limitations.slice(0,-1)})
   expect(Math.ceil(storedPacket.length/3)).toBe(53108)
  }finally{
   estimate.mockRestore()
  }
 })
 it('removes five completed notifications in oldest-first order from an oversized packet',()=>{
  const additional_sources=[
   source('notification:a','2026-11-06',{status:'done'}),
   source('notification:b','2026-11-05',{status:'completed'}),
   source('notification:c','2026-11-04',{status:'dismissed'}),
   source('notification:d','2026-11-03',{status:'open'}),
   source('notification:e','2026-11-02',{status:'read'}),
   source('notification:f','2026-11-01',{status:'completed'}),
  ]
  const estimate=vi.spyOn(contextBudget,'estimateTextTokensConservative')
  try{
   const result=buildSystemCInput({...base,max_tokens:100,additional_sources})
   const seen=estimate.mock.calls.map(([packet])=>markdownHandles(packet))
   expect(seen.filter((sources,index)=>sources.length!==seen[index-1]?.length)).toEqual([
    [1,2,3,4,5,6],
    [2,3,4,5,6],
    [3,4,5,6],
    [3,5,6],
    [3,6],
    [3],
   ])
   expect(result.omitted_count).toBe(5)
   expect(result.packet.sources.map(({source})=>result.handle_map[source].ref)).toEqual(['notification:d'])
  }finally{
   estimate.mockRestore()
  }
 })
 it('omits oldest completed notifications only, records the count and keeps the originals',()=>{
  const subject_ref='contact:shared'
  const sources=[source('notification:a','2026-11-01',{status:'completed',source_refs:[subject_ref]}),
   source('notification:b','2026-11-02',{status:'open',source_refs:[subject_ref]})]
  const knowledge=[{ref:'atomic_unit:a',subject_ref},{ref:'atomic_unit:b',subject_ref:'notification:a'}]
  const result=buildSystemCInput({...base,max_tokens:100,additional_sources:sources,knowledge})
  expect(result.omitted_count).toBe(1);expect(result.packet.sources.map(x=>x.source)).toEqual([2]);expect(result.handle_map[1].ref).toBe('notification:a')
  expect(result.packet.knowledge.map(unit=>unit.about_sources)).toEqual([[2],[]])
 })
 it('links each knowledge unit to the exact visible source numbers and marks owner knowledge',()=>{
  const subject='contact:00000000-0000-4000-8000-000000000001'
  const other=`${subject}-other`
  const result=buildSystemCInput({...base,additional_sources:[
   source('notification:later','2026-11-03',{source_refs:[subject,subject]}),
   source(other,'2026-11-02'),
   source(subject,'2026-11-01',{source_refs:[subject]}),
   source('notification:test','2026-11-04',{source_refs:[subject],is_test:true}),
  ],knowledge:[
   {ref:'atomic_unit:c',subject_ref:'user:owner',label:'Owner'},
   {ref:'atomic_unit:b',subject_ref:'contact:unmatched',label:'Unmatched'},
   {ref:'atomic_unit:a',subject_ref:subject,label:'Matched'},
   {ref:'atomic_unit:d',label:'Without subject'},
  ]})
  expect(result.packet.sources.map(row=>row.source)).toEqual([1,2,3])
  expect(result.packet.knowledge.map(({source,label,about_sources,about})=>({source,label,about_sources,about}))).toEqual([
   {source:4,label:'Matched',about_sources:[1,3],about:undefined},
   {source:5,label:'Unmatched',about_sources:[],about:undefined},
   {source:6,label:'Owner',about_sources:[],about:'owner'},
   {source:7,label:'Without subject',about_sources:[],about:undefined},
  ])
  const packet=JSON.stringify(result.packet)
  expect(packet).not.toContain('subject_ref')
  expect(packet).not.toContain(subject)
  expect(packet).not.toContain('user:owner')
 })
 it('keeps private refs outside model facts including owner-first knowledge',()=>{
  const ref='contact:00000000-0000-4000-8000-000000000001'
  const result=buildSystemCInput({...base,knowledge:[{ref,value:{owner_id:ref,statement:'Die Firma gehört Alex.'},authority_class:'user_explicit'}]})
  expect(JSON.stringify(result.packet)).not.toContain(ref);expect(result.handle_map[1].ref).toBe(ref)
  expect(result.packet.knowledge[0].authority_class).toBe('user_explicit')
 })
 it('bounds appointments to today..+14 days, merges copies, drops declined, and announces every cut',()=>{
  const ev=(ref:string,title:string,start:string,extra={})=>({ref,title,start_at:start,end_at:new Date(Date.parse(start)+3600000).toISOString(),start_date:null,end_date:null,is_all_day:false,calendar_name:'A',...extra})
  const events=[ev('calendar_event:old','Alt','2026-10-01T09:00:00Z'),ev('calendar_event:far','Spaet','2026-12-24T09:00:00Z'),
   ev('calendar_event:a1','Jour Fixe','2026-11-11T10:00:00Z'),ev('calendar_event:a2','Jour Fixe','2026-11-11T10:00:00Z',{calendar_name:'B'}),
   ev('calendar_event:no','Abgesagt','2026-11-12T10:00:00Z',{participants:[{self:true,responseStatus:'declined'}]}),
   ev('calendar_event:open','Offene Einladung','2026-11-12T09:00:00Z',{own_response_status:'needsAction',participants:[{self:true,responseStatus:'declined'}]}),
   ev('calendar_event:b','Zahnarzt','2026-11-10T08:00:00Z')]
  const selection=selectSystemCAppointments(events,'2026-11-10','Europe/Vienna')
  expect(selection.rows.map(r=>r.ref)).toEqual(['calendar_event:b','calendar_event:a1','calendar_event:open']);expect(selection.rows[1].calendar_names).toEqual(['A','B'])
  const result=buildSystemCInput({...base,appointment_selection:selection,additional_sources:selection.rows.map(row=>({kind:'Termin' as const,row}))})
  expect(result.available_counts?.Termin).toBe(7);expect(result.caps).toEqual([expect.objectContaining({kind:'Termin',included:3,available:7})])
  const open=result.packet.sources.find(row=>row.title==='Offene Einladung')
  expect(open).toMatchObject({kind:'Termin',decision_only:true,needs_decision:true,context:{own_response_status:'needsAction'}})
  expect(open?.decision_question).toBeTruthy()
  expect(open?.options).toBeUndefined()
  expect(result.packet.sources.some(row=>row.title==='Abgesagt')).toBe(false)
  expect(result.packet.limitations.join(' ')).toContain('3 of 7 Termin included, rest: 2 outside today..+14 days')
 })
})
