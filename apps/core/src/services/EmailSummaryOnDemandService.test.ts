import {it,expect,vi} from 'vitest'
import {createRecordingKysely} from '../tests/recording-kysely'
import {emailReplyJudgmentSourceHash} from './EmailReplyJudgmentService'
vi.mock('../config/database',()=>({getDatabase:vi.fn()}))
const run=vi.hoisted(()=>vi.fn())
vi.mock('../heartbeat/executors/emailEnrichSummary',()=>({runEmailEnrichSummary:run,writeEmailEnrichSummary:vi.fn()}))
import {EmailSummaryOnDemandService,runWithHumanEmailSummary} from './EmailSummaryOnDemandService'
const actor={tenantId:'11111111-1111-4111-8111-111111111111',userId:'22222222-2222-4222-8222-222222222222',messageId:'33333333-3333-4333-8333-333333333333',requestId:'44444444-4444-4444-8444-444444444444'}
const source={subject:'TEST summary',body_clean_text:'Full TEST body',body_text:'Full TEST body'}
const hash=emailReplyJudgmentSourceHash(source)
const message={...source,id:actor.messageId,ai_allowed:true,ai_summary:'A saved TEST summary.',flags:{mail_content_preview:{source:'summary',source_hash:hash}}}
it('refuses direct/background calls before any database or model access',async()=>{
 const {db,queries}=createRecordingKysely(()=>[])
 await expect(new EmailSummaryOnDemandService(db).summarize(actor)).rejects.toMatchObject({code:'HUMAN_SUMMARY_REQUIRED'})
 expect(queries).toHaveLength(0);expect(run).not.toHaveBeenCalled()
})
it('replays a durable error receipt without another model call',async()=>{
 const response={http:424,body:{ai_summary:null,status:'error',code:'SUMMARY_UNAVAILABLE'}}
 const {db}=createRecordingKysely(i=>i===0?[message]:i===3?[{...message,source_hash:hash}]:i===4?[{id:'receipt',object_id:actor.messageId,metadata:{source_hash:hash,response}}]:[])
 const result=await runWithHumanEmailSummary(actor,()=>new EmailSummaryOnDemandService(db).summarize(actor))
 expect(result).toEqual(response);expect(run).not.toHaveBeenCalled()
})
it('returns and receipts an already saved summary without another model call',async()=>{
 const {db}=createRecordingKysely(i=>i===0?[message]:i===3?[{...message,source_hash:hash}]:i===6?[{id:'receipt'}]:[])
 const result=await runWithHumanEmailSummary(actor,()=>new EmailSummaryOnDemandService(db).summarize(actor))
 expect(result).toEqual({http:200,body:{ai_summary:message.ai_summary,status:'existing'}});expect(run).not.toHaveBeenCalled()
})
