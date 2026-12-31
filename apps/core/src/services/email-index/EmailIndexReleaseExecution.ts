import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { emailIndexExecutionMailAllowed } from '../../db/repositories/emailMessage'
import { resolveBackgroundProcessingCutoff } from '../../workers/processingCutoff'
import { releasedSignalMail } from './EmailIndexReleasePredicate'
import type { EmailIndexScope } from './EmailIndexSource'

type Mail={id:string;tenant_id:string;user_id:string;received_at:Date|string|null;sent_at:Date|string|null}
/** Recheck historical queued jobs BEFORE pipeline claims, provider work or materialization. */
export async function emailIndexExecutionAllowed(db:Kysely<Database>,mail:Mail):Promise<boolean>{
  const cutoff=resolveBackgroundProcessingCutoff({cutoff:process.env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC})
  if(!cutoff)return true
  const at=mail.received_at??mail.sent_at
  if(at && new Date(at).getTime()>cutoff.getTime())return true
  const actor=getDatabaseTenantContext()
  if(!actor || actor.tenantId && actor.tenantId!==mail.tenant_id || actor.userId && actor.userId!==mail.user_id)return false
  if(!actor.userId && !['worker','platform_worker'].includes(actor.tenantRole??''))return false
  return runWithDatabaseTenantContext({...actor,tenantId:mail.tenant_id,userId:mail.user_id,isPlatformAdmin:false},async()=>{
    return emailIndexExecutionMailAllowed(db,mail.tenant_id,mail.user_id,mail.id,cutoff)
  })
}

/** Same idempotent arrival path as normal import; a failed handoff stays durable for retry. */
export async function handoffReleasedIndexSources(db:Kysely<Database>,scope:EmailIndexScope,cutoff:Date){
  const pending=(await sql<{id:string;source_hash:string}>`SELECT approval.email_message_id AS id,approval.source_hash
    FROM public.email_index_release approval JOIN public.email_message released_mail
      ON released_mail.tenant_id=approval.tenant_id AND released_mail.id=approval.email_message_id AND released_mail.user_id=approval.user_id
    WHERE approval.tenant_id=${scope.tenantId}::uuid AND approval.user_id=${scope.userId}::uuid
      AND approval.retrieval_handoff_at IS NULL AND ${releasedSignalMail(cutoff,'released_mail')}
    ORDER BY approval.approved_at,approval.email_message_id LIMIT 20`.execute(db)).rows
  if(!pending.length)return {pending:0,handed_off:0}
  const {ensurePreparedRetrievalArrival}=await import('../prepared-work/PreparedRetrievalPipelineService')
  let handedOff=0
  for(const source of pending){
    const result=await ensurePreparedRetrievalArrival({...scope,objectType:'email_message',objectId:source.id})
    if(result.outcome==='queued'||result.outcome==='unchanged'){
      await sql`UPDATE public.email_index_release SET retrieval_handoff_at=clock_timestamp()
        WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid
          AND email_message_id=${source.id}::uuid AND source_hash=${source.source_hash}`.execute(db)
      handedOff++
    }
  }
  return {pending:pending.length,handed_off:handedOff}
}
