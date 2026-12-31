import { catchUpReleasedEmailAttachments } from '../services/email-index/EmailIndexAttachmentRelease'
import { intakeMailInquiries } from '../services/LeadIntakeService'
import { handoffReleasedIndexSources } from '../services/email-index/EmailIndexReleaseExecution'
import { releaseSignalMails, type EmailIndexReleaseCursor } from '../services/email-index/EmailIndexReleaseService'
import { sql } from 'kysely'
import { getDatabase } from '../config/database'
import { env } from '../config/env'
import { getCapturedRuntimeEnvironment } from '../config/runtimeEnvironment'
import { readHeartbeatTenantRolloutGate, resolveHeartbeatTenantGateForRuntime } from '../heartbeat/rollout'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { refreshContactMailAdmissions } from '../services/email-index/ContactMailAdmission'
import { emailIndexErrorCode, sweepEmailIndex } from '../services/email-index/EmailIndexSweeper'
import { readmitAdmittedMailChunks, retireNoiseMailChunks } from '../services/prepared-work/PreparedChunkService'
import { resolveBackgroundProcessingCutoff } from './processingCutoff'

/** Separate worker maintenance loop, never awaited by an importer or heartbeat dispatcher.
 * No new queue/lane enum; existing root-managed heartbeat gate and Demo tenant binding apply.
 */
export function startEmailIndexSweep(){
  let timer:ReturnType<typeof setTimeout>|undefined,active:Promise<void>|undefined,stopped=false
  let paused=false
  const abort=new AbortController()
  const cursors=new Map<string,string>()
  const newCursors=new Map<string,string>()
  const releaseCursors=new Map<string,EmailIndexReleaseCursor>()
  const billingPauses=new Map<string,string>()
  const tick=async()=>{
    try{
      const queues=process.env.SARA_WORKER_ENABLED_QUEUES?.split(',').map(s=>s.trim())??[]
      const explicitlyEmpty=Object.hasOwn(process.env,'SARA_WORKER_ENABLED_QUEUES') && queues.every(q=>!q)
      if(getCapturedRuntimeEnvironment()!=='demo' || process.env.HEARTBEAT_ENABLED!=='true' || explicitlyEmpty
        || queues.length>0 && !queues.includes('heartbeat_tick'))return
      const gate=resolveHeartbeatTenantGateForRuntime('demo',readHeartbeatTenantRolloutGate())
      // S-01 Demo canary stays on the existing root-bound owner tenant. Other tenant entries
      // in the shared heartbeat allowlist do not authorize this new classifier rollout.
      const boundOwners=new Set(process.env.SARA_ASSET_PROCESSING_TENANT_IDS?.split(',').map(s=>s.trim())??[])
      const tenantIds=[...gate.tenantAllowlist].filter(id=>boundOwners.has(id))
      if(gate.defaultDenied || tenantIds.length===0)return
      const cutoff=resolveBackgroundProcessingCutoff({cutoff:env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC,required:true})!
      const db=getDatabase()
      const owners=await runWithDatabaseTenantContext({tenantId:null,userId:null,tenantRole:'platform_worker',isPlatformAdmin:true},()=>
        db.selectFrom('integration_account').select(['tenant_id','user_id']).distinct()
          .where('tenant_id','in',tenantIds).where('user_id','is not',null)
          .where('provider','in',['imap','google','microsoft']).where('status','=','active')
          .where(sql<boolean>`deleted_at IS NULL`).orderBy('tenant_id').orderBy('user_id').execute())
      for(const owner of owners){
        if(stopped)break
        if(!owner.user_id || !tenantIds.includes(owner.tenant_id))continue
        try{
          const ownerKey=owner.tenant_id+':'+owner.user_id
          try{
            const contactMails=await runWithDatabaseTenantContext({tenantId:owner.tenant_id,userId:owner.user_id,tenantRole:'worker',isPlatformAdmin:false},()=>
              refreshContactMailAdmissions(db,{tenantId:owner.tenant_id,userId:owner.user_id!},cutoff,{signal:abort.signal}))
            if(contactMails.selected)console.info('Email admission of saved contacts',{tenant_id:owner.tenant_id,user_id:owner.user_id,...contactMails})
          }catch(error){console.warn('Email admission of saved contacts unavailable',{tenant_id:owner.tenant_id,code:emailIndexErrorCode(error)})}
          if(stopped)break
          const retired=await runWithDatabaseTenantContext({tenantId:owner.tenant_id,userId:owner.user_id,tenantRole:'worker',isPlatformAdmin:false},()=>
            retireNoiseMailChunks(db,{tenantId:owner.tenant_id,userId:owner.user_id!},cutoff,500))
          if(retired.mails)console.info('Email noise source retirement',{tenant_id:owner.tenant_id,user_id:owner.user_id,...retired})
          const readmitted=await runWithDatabaseTenantContext({tenantId:owner.tenant_id,userId:owner.user_id,tenantRole:'worker',isPlatformAdmin:false},()=>
            readmitAdmittedMailChunks(db,{tenantId:owner.tenant_id,userId:owner.user_id!},cutoff,500))
          if(readmitted.mails)console.info('Email noise source readmission',{tenant_id:owner.tenant_id,user_id:owner.user_id,...readmitted})
          const newResult=await runWithDatabaseTenantContext({tenantId:owner.tenant_id,userId:owner.user_id,tenantRole:'worker',isPlatformAdmin:false},()=>
            sweepEmailIndex(db,{tenantId:owner.tenant_id,userId:owner.user_id!},cutoff,{signal:abort.signal,afterId:newCursors.get(ownerKey),newOnly:true}))
          if(stopped)break
          if(!newResult.locked && newResult.nextCursor!==undefined){if(newResult.nextCursor)newCursors.set(ownerKey,newResult.nextCursor);else newCursors.delete(ownerKey)}
          // A pass that selects nothing is a result too: refused mail is no longer re-selected.
          if(newResult.scanned!==undefined || newResult.locked)console.info('Email index sweep new mails',{tenant_id:owner.tenant_id,user_id:owner.user_id,...newResult})
          // A locked or billing-paused first pass must not start another classification pass.
          const result=newResult.retryAt || newResult.locked ? newResult : await runWithDatabaseTenantContext({tenantId:owner.tenant_id,userId:owner.user_id,tenantRole:'worker',isPlatformAdmin:false},()=>
            sweepEmailIndex(db,{tenantId:owner.tenant_id,userId:owner.user_id!},cutoff,{signal:abort.signal,afterId:cursors.get(ownerKey)}))
          if(stopped)break
          if(!result.locked && result.nextCursor!==undefined){if(result.nextCursor)cursors.set(ownerKey,result.nextCursor);else cursors.delete(ownerKey)}
          if(result.retryAt){
            if(billingPauses.get(ownerKey)!==result.retryAt)console.info('Email index sweep deferred',{tenant_id:owner.tenant_id,user_id:owner.user_id,reason:'provider_billing',retry_at:result.retryAt})
            billingPauses.set(ownerKey,result.retryAt)
          }else billingPauses.delete(ownerKey)
          const release=await runWithDatabaseTenantContext({tenantId:owner.tenant_id,userId:owner.user_id,tenantRole:'worker',isPlatformAdmin:false},()=>
            releaseSignalMails(db,{tenantId:owner.tenant_id,userId:owner.user_id!},cutoff,{afterCursor:releaseCursors.get(ownerKey)}))
          if(stopped)break
          if(release.nextCursor!==undefined){if(release.nextCursor)releaseCursors.set(ownerKey,release.nextCursor);else releaseCursors.delete(ownerKey)}
          if(!release.enabled)releaseCursors.delete(ownerKey)
          await runWithDatabaseTenantContext({tenantId:owner.tenant_id,userId:owner.user_id,tenantRole:'worker',isPlatformAdmin:false},()=>
            handoffReleasedIndexSources(db,{tenantId:owner.tenant_id,userId:owner.user_id!},cutoff))
          if(stopped)break
          const attachments=await runWithDatabaseTenantContext({tenantId:owner.tenant_id,userId:owner.user_id,tenantRole:'worker',isPlatformAdmin:false},()=>
            catchUpReleasedEmailAttachments(db,{tenantId:owner.tenant_id,userId:owner.user_id!},cutoff))
          if(attachments.selected)console.info('Email index attachment catch-up',{tenant_id:owner.tenant_id,user_id:owner.user_id,...attachments})
          if(release.approved||release.examined)console.info('Email index signal release',{tenant_id:owner.tenant_id,user_id:owner.user_id,...release})
          if(!stopped)try{
            const leads=await runWithDatabaseTenantContext({tenantId:owner.tenant_id,userId:owner.user_id,tenantRole:'worker',isPlatformAdmin:false},()=>
              intakeMailInquiries(db,{tenantId:owner.tenant_id,userId:owner.user_id!},{workerId:'email-index:'+process.pid,signal:abort.signal}))
            if(leads.enabled)console.info('Mail inquiry leads',{tenant_id:owner.tenant_id,user_id:owner.user_id,...leads})
          }catch(error){console.warn('Mail inquiry lead intake unavailable',{tenant_id:owner.tenant_id,code:emailIndexErrorCode(error)})}
          if(result.scanned!==undefined || result.locked)console.info('Email index sweep',{tenant_id:owner.tenant_id,user_id:owner.user_id,...result})
        }catch(error){console.warn('Email index sweep retryable failure',{tenant_id:owner.tenant_id,code:emailIndexErrorCode(error)})}
      }
    }catch(error){console.warn('Email index sweep unavailable',{code:emailIndexErrorCode(error)})}
    finally{if(!stopped&&!paused){timer=setTimeout(run,60_000);timer.unref()}}
  }
  const run=()=>{if(!stopped&&!paused)active=tick()}
  timer=setTimeout(run,30_000);timer.unref()
  return Object.assign(
    async()=>{stopped=true;abort.abort();if(timer)clearTimeout(timer);await active},
    {async drain(){paused=true;if(timer)clearTimeout(timer);await active}}
  )
}
