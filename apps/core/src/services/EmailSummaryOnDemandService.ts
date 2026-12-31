import { hydrateEmailMessageRaw } from './EmailMessageRawService'
import {AsyncLocalStorage} from 'node:async_hooks'
import {sql,type Kysely} from 'kysely'
import {getDatabase,type Database} from '../config/database'
import {getDatabaseTenantContext} from './DatabaseTenantContext'
import {OperationError} from '../utils/errors'
import {emailReplyJudgmentSourceHash} from './EmailReplyJudgmentService'
import {findEmailSummarySource,lockEmailSummaryClaim,lockEmailSummaryForWrite} from '../db/repositories/emailMessage'
import {emailTriageService} from './EmailTriageService'
import {runEmailEnrichSummary,writeEmailEnrichSummary} from '../heartbeat/executors/emailEnrichSummary'
import {auditLogService} from './logging/AuditLogService'
type Actor={tenantId:string;userId:string;messageId:string;requestId:string}
const scope=new AsyncLocalStorage<Actor>()
export function runWithHumanEmailSummary<T>(actor:Actor,work:()=>T){
  if(getDatabaseTenantContext()?.canonicalAgentOperation)throw new OperationError('Human summary request required.','HUMAN_SUMMARY_REQUIRED',403)
  return scope.run(Object.freeze({...actor}),work)
}
export class EmailSummaryOnDemandService{
  constructor(private db:Kysely<Database>=getDatabase()){}
  async summarize(actor:Actor){
    const current=scope.getStore()
    if(!current||getDatabaseTenantContext()?.canonicalAgentOperation||Object.entries(actor).some(([key,value])=>current[key as keyof Actor]!==value))
      throw new OperationError('Human summary request required.','HUMAN_SUMMARY_REQUIRED',403)
    const message=await findEmailSummarySource({tenantId:actor.tenantId,trx:this.db},actor.userId,actor.messageId)
    if(!message)throw new OperationError('Message or owner mailbox unavailable.','MAILBOX_NOT_FOUND',404)
    await hydrateEmailMessageRaw(this.db,actor.tenantId,message)
    const sourceHash=emailReplyJudgmentSourceHash(message)
    const key=`email.summary:${actor.userId}:${actor.requestId}`
    const claim=await this.db.transaction().execute(async tx=>{
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${actor.tenantId+':'+key},0))`.execute(tx)
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${actor.tenantId+':email.summary:'+actor.messageId},0))`.execute(tx)
      const fresh=await lockEmailSummaryClaim({tenantId:actor.tenantId,trx:tx},actor.userId,actor.messageId)
      if(!fresh||fresh.source_hash!==sourceHash)throw new OperationError('Mail content changed. Retry with a new request_id.','SUMMARY_SOURCE_CHANGED',409)
      const preview=(fresh.flags as Record<string,any>|null)?.mail_content_preview
      const cached=fresh.ai_summary?.trim()&&preview?.source==='summary'&&preview.source_hash===sourceHash
        ?{http:200,body:{ai_summary:fresh.ai_summary,status:'existing'}}:null
      const receipt=await tx.selectFrom('pipeline_run').selectAll().where('tenant_id','=',actor.tenantId).where('idempotency_key','=',key).executeTakeFirst()
      if(receipt){
        if(receipt.object_id!==actor.messageId)throw new OperationError('request_id belongs to another mail.','REQUEST_ID_CONFLICT',409)
        if(receipt.metadata.source_hash!==sourceHash)throw new OperationError('Mail content changed. Retry with a new request_id.','SUMMARY_SOURCE_CHANGED',409)
        if(cached&&(!receipt.metadata.response||receipt.metadata.response.http===202)){
          await tx.updateTable('pipeline_run').set({status:'success',last_finished_at:new Date(),metadata:sql`metadata||${JSON.stringify({response:cached})}::jsonb`})
            .where('tenant_id','=',actor.tenantId).where('id','=',receipt.id).execute()
          return {response:cached}
        }
        if(receipt.metadata.response?.http===202){
          const active=await tx.selectFrom('pipeline_run').select('id').where('tenant_id','=',actor.tenantId)
            .where('object_id','=',actor.messageId).where('step_name','=','human.summary').where('status','=','running').executeTakeFirst()
          if(!active){
            const failed={http:424,body:{ai_summary:null,status:'error',code:'SUMMARY_UNAVAILABLE',error:'The concurrent summary produced no saved result. Retry with a new request_id.'}}
            await tx.updateTable('pipeline_run').set({status:'error',last_finished_at:new Date(),metadata:sql`metadata||${JSON.stringify({response:failed})}::jsonb`})
              .where('tenant_id','=',actor.tenantId).where('id','=',receipt.id).execute()
            return {response:failed}
          }
        }
        return {response:receipt.metadata.response??cached??{http:202,body:{ai_summary:null,status:'processing'}}}
      }
      if(!cached&&!fresh.ai_allowed)throw new OperationError('AI processing is disabled for this mail.','SUMMARY_AI_POLICY_DENIED',403)
      const running=await tx.selectFrom('pipeline_run').select('id').where('tenant_id','=',actor.tenantId)
        .where('object_id','=',actor.messageId).where('step_name','=','human.summary').where('status','=','running').executeTakeFirst()
      const response=cached??(running?{http:202,body:{ai_summary:null,status:'processing'}}:null)
      const row=await tx.insertInto('pipeline_run').values({tenant_id:actor.tenantId,idempotency_key:key,lane:'email.enrich',
        object_type:'email_message',object_id:actor.messageId,step_name:'human.summary',step_version:'v1',
        status:cached?'success':running?'skipped':'running',attempt:1,worker_id:`human:${actor.userId}`,last_started_at:new Date(),
        metadata:{actor_user_id:actor.userId,request_id:actor.requestId,source_hash:sourceHash,...(response?{response}:{})},
      }).returning('id').executeTakeFirstOrThrow()
      return {id:row.id,response}
    })
    if(claim.response)return claim.response
    if(!('id' in claim)||!claim.id)throw new OperationError('Summary request could not be claimed.','SUMMARY_CLAIM_FAILED',503)
    const runId=claim.id
    const started=Date.now()
    let response:{http:number;body:Record<string,unknown>}
    try{
      const settings=await emailTriageService.getEffectiveSettings({tenantId:actor.tenantId,userId:actor.userId})
      const result=await runEmailEnrichSummary(message,settings,true)
      if(!result.summary||result.aiStep.trace?.fallback_used)
        throw new OperationError(result.aiStep.trace?.fallback_reason||'The enrich model returned no valid summary.','SUMMARY_UNAVAILABLE',424)
      if(result.contentPreview.truncated)throw new OperationError(`The existing enrich path read ${result.inputChars} of ${result.totalChars} characters. No incomplete summary was saved. Retry after complete-context enrichment is available.`,'SUMMARY_CONTEXT_INCOMPLETE',424)
      await this.db.transaction().execute(async tx=>{
        const before=await lockEmailSummaryForWrite({tenantId:actor.tenantId,trx:tx},actor.userId,actor.messageId,sourceHash)
        if(!before)throw new OperationError('Mail content changed. Retry with a new request_id.','SUMMARY_SOURCE_CHANGED',409)
        await writeEmailEnrichSummary(tx,message,{ai_summary:result.summary,
          flags:sql`coalesce(flags,'{}'::jsonb)||${JSON.stringify({mail_content_preview:result.contentPreview})}::jsonb`})
        await auditLogService.logMutation(tx,{tenantId:actor.tenantId,actorType:'user',actorId:actor.userId,traceId:actor.requestId,source:'email.human_summary'},
          {action:'update',entityType:'email_message',entityId:actor.messageId,revisions:[{tableName:'email_message',recordPk:actor.messageId,op:'U',before:{ai_summary:before.ai_summary},after:{ai_summary:result.summary}}]})
        const success={http:200,body:{ai_summary:result.summary,status:'completed'}}
        await tx.updateTable('pipeline_run').set({status:'success',last_finished_at:new Date(),duration_ms:Date.now()-started,
          metadata:sql`metadata||${JSON.stringify({response:success})}::jsonb`})
          .where('tenant_id','=',actor.tenantId).where('id','=',runId).execute()
      })
      response={http:200,body:{ai_summary:result.summary,status:'completed'}}
    }catch(error){
      const known=error instanceof OperationError
      response={http:known?error.statusCode:502,body:{ai_summary:null,status:'error',code:known?error.code:'SUMMARY_FAILED',
        error:known?error.message:'Enrich summary failed. Retry with a new request_id.'}}
    }
    if(response.http!==200)await this.db.updateTable('pipeline_run').set({status:'error',last_finished_at:new Date(),
      duration_ms:Date.now()-started,metadata:sql`metadata||${JSON.stringify({response})}::jsonb`,
    }).where('tenant_id','=',actor.tenantId).where('id','=',runId).execute()
    return response
  }
}
export const emailSummaryOnDemandService=new EmailSummaryOnDemandService()
