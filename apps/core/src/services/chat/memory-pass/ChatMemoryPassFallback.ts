import { agentSessionScope } from '../../../db/repositories/agentSession'
import { findMemoryPassProposal } from '../../../db/repositories/agentSessionEvents'
import type {Kysely} from 'kysely'
import type {Database} from '../../../config/database'
import {TenantAccessService,TenantAccessError} from '../../TenantAccessService'
import {memoryPassConflictCodes} from './ChatMemoryPassFailure'
import {chatMemoryPassRunId} from './ChatMemoryPassTrigger'
import {runtimeEventDedupId} from '../../../ai-employees/canonical/runtime/emitRuntimeEvent'

export interface MemoryPassFallback {
  pass_job_id: string
  failure_code: string
  /** Server-selected identities from this exact pass, never supplied by the model. */
  candidate_unit_ids?: readonly string[]
}
const denied = new Set(['MEMORY_PASS_THREAD_ARCHIVED','MEMORY_PASS_SOURCE_FENCE_INVALID',
  'MEMORY_PASS_ACCESS_DENIED','MEMORY_PASS_LEASE_INVALID','MEMORY_PASS_WRITE_DISABLED',
  'MEMORY_PASS_WIRE_SCOPE_MISMATCH','MEMORY_PASS_REPLY_UNAVAILABLE',
  'MEMORY_PASS_SOURCE_ATTEMPT_UNAVAILABLE','42501'])
const object = (v:unknown):Record<string,unknown> => v && typeof v==='object' ? v as Record<string,unknown> : {}

/** A terminal technical failure authorizes only the same turn's governed classic reader. */
export async function readMemoryPassFallback(db:Kysely<Database>, scope:{
  tenantId:string;turnId:string;runId:string;threadId:string;userMessageId:string;finalMessageId:string;
  requestedByUserId:string|null;sessionId?:string
}, passJobId:string):Promise<MemoryPassFallback|null> {
  if (!scope.requestedByUserId) return null
  const job = await db.selectFrom('prepared_job').select(['source_job_table','source_job_id','job_version','status','attempt','metrics_json','error_json'])
    .where('tenant_id','=',scope.tenantId).where('id','=',passJobId).executeTakeFirst()
  const m=object(object(job?.metrics_json).memory_pass), error=object(job?.error_json)
  const code=typeof error.cause_code==='string'?error.cause_code:typeof error.failed_reason==='string'?error.failed_reason:null
  if (!job || job.status!=='permanent_error' || job.job_version!=='chat_memory_pass' ||
      job.source_job_table!=='chat_turn' || job.source_job_id!==scope.turnId ||
      m.dry_run!==false || m.catalog_variant!==true || m.compaction_id!==undefined ||
      m.background_checkpoint_id!==undefined || m.recovery_attempt!==undefined ||
      !code || denied.has(code) || (memoryPassConflictCodes.has(code) && !(job.attempt >= 3)) || m.source_run_id!==scope.runId || m.thread_id!==scope.threadId ||
      m.user_message_id!==scope.userMessageId || m.reply_message_id!==scope.finalMessageId ||
      m.requested_by_user_id!==scope.requestedByUserId) return null
  const turn=await db.selectFrom('chat_turn').selectAll().where('tenant_id','=',scope.tenantId).where('id','=',scope.turnId).executeTakeFirst()
  const thread=await db.selectFrom('chat_threads').select(['owner_user_id','is_archived'])
    .where('tenant_id','=',scope.tenantId).where('id','=',scope.threadId).executeTakeFirst()
  if (!turn || turn.status!=='completed' || turn.terminal_reason!=='assistant_reply_persisted' || turn.cancel_requested_at ||
      turn.thread_id!==scope.threadId || turn.requested_by_user_id!==scope.requestedByUserId ||
      turn.user_message_id!==scope.userMessageId || turn.final_message_id!==scope.finalMessageId ||
      turn.agent_session_id!==m.session_id || (scope.sessionId && turn.agent_session_id!==scope.sessionId) ||
      !thread || thread.is_archived || thread.owner_user_id!==scope.requestedByUserId) return null
  const access=await new TenantAccessService({db}).resolveTenantContextFresh({requestedTenantId:scope.tenantId,userId:scope.requestedByUserId})
    .catch(error=>{if(error instanceof TenantAccessError)return null;throw error})
  if (!access) return null
  if (access.tenantId!==scope.tenantId || !access.memberships.some(m=>m.tenant_id===scope.tenantId && ['admin','user'].includes(m.role))) return null
  const passRunId = chatMemoryPassRunId(scope.tenantId, scope.turnId)
  const nativeIds = (value: unknown): string[] => Array.isArray(value) ? [...new Set(value.filter((id): id is string =>
    typeof id === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)))] : []
  const checkpoint = await findMemoryPassProposal(agentSessionScope(scope.tenantId, db), {
    sessionId: turn.agent_session_id!, id: runtimeEventDedupId('chat-memory-pass-proposal', scope.tenantId, passRunId),
  })
  const metadata = object(checkpoint?.metadata), savedSource = object(metadata.source)
  const identity = {tenantId:scope.tenantId,turnId:scope.turnId,sourceRunId:scope.runId,
    sessionId:turn.agent_session_id,threadId:scope.threadId,requestedByUserId:scope.requestedByUserId,
    userMessageId:scope.userMessageId,replyMessageId:scope.finalMessageId}
  let candidateUnitIds: string[] | undefined
  if (metadata.schema === 'sara.chat-memory-pass-proposal.v1' && metadata.run_id === passRunId &&
      Object.keys(savedSource).length === Object.keys(identity).length &&
      Object.entries(identity).every(([key, value]) => savedSource[key] === value)) {
    if (Array.isArray(metadata.candidate_unit_ids)) candidateUnitIds = nativeIds(metadata.candidate_unit_ids)
    // A failed model may leave only a started checkpoint. Missing candidates grant no target.
    try {
      const memories = object(object(object(JSON.parse(checkpoint!.content)).payload).candidates).memories
      if (metadata.state === 'ready' && Array.isArray(memories) && !Array.isArray(metadata.candidate_unit_ids))
        candidateUnitIds = nativeIds(memories.map(memory => object(memory).unitId))
    } catch { /* Keep the owner statement even when the old checkpoint has no usable targets. */ }
  }
  return {pass_job_id:passJobId,failure_code:code,
    ...(candidateUnitIds ? {candidate_unit_ids:candidateUnitIds} : {})}
}
